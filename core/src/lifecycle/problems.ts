import { createHash } from "node:crypto";
import { z } from "zod";
import { append, pagedSince } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { needSubject, signinPageKey, signinSubjects } from "../work/index.ts";
import { reservedNameClaim } from "../modhost/registry.ts";
import type { OwnerNotice } from "./review.ts";

// The kernel's own check after an update (owner, 2026-12-09: "if they face these issues, their Aiden creates issues on our
// repo"). For a day after a release opens, the update loop runs it; each problem it can see in its own tables becomes one
// `upgrade.problem` event, which the module that files product bugs (github: `github_product_issue`) turns into an issue or a
// comment on the issue carrying its fingerprint. What goes public is built here from a closed vocabulary: fixed text, the
// names of official modules, connections, settings and routines, and an official module's own load error. An enabled official
// module refused at load is filed; a local or third-party one (or one using an official name) is the install's own code, so
// the owner is told (one info notice naming it and its Modules page, where its loader text stays), never filed. A local or
// third-party agent or routine is counted, never named. Nobody filed a problem within a few minutes (GitHub not connected,
// no product repo set, the github module off): the owner is told once, with a prefilled new-issue link for each.
// A sign-in that was connected under the release before and needs connecting now is also the owner's alone to fix, whatever
// broke it: they are paged once per sign-in, on the subject an agent's access page uses, unless one already reached them.

const DAY_MS = 86_400_000;
/** How often the check runs while a release is in its first day. */
const PASS_MS = 10 * 60_000;
/** How long a recorded problem waits for its filer before the owner gets the link instead. */
const FILE_WAIT_MS = 5 * 60_000;
const SETTLE_MS = 30 * 60_000;
/** Failed or refused runs of one kind, in one module, since the release opened, that make a problem. */
const RUN_FAILURES = 5;
const LINES = 20;
const LINE_MAX = 300;
const LINK_MAX = 1_200;
const NOTICE_MAX = 3_800;
// Refusals that are the owner's settings or the run being replaced, not a defect.
// A run refused because its authority changed under it (a setting, a freeze) is the kernel working as meant, not a defect.
const NOT_A_DEFECT = new Set(["superseded", "spend_limit", "task_limit", "paused", "stale_authority"]);
/** The cutover report's rows that are a problem: what legacy had that the new core did not carry as legacy ran it. */
const CUTOVER_KINDS = ["module", "setting", "grant", "schedule", "module-store", "module-table", "module-work", "local_module"];
// Rows the import lists by design (the host carries its own settings; a retired agent or a module left off keeps no grants;
// legacy grants beyond the new manifests are not widened).
const BY_DESIGN = [/^retired: /, /^carried into push_decide/, /^a host setting/, /^no agent of this key/, /^its module is not loaded/, /^the new manifests don't give this agent/, /^no module of this name in the new core: not enabled/];
const UNKNOWN_TOOL = /^the new manifests have no such tool/;

type Problem = { fingerprint: string; module: string; title: string; check: string; lines: string[] };
/** The event's body: everything a filer needs, already public-safe. */
type ProblemBody = { fingerprint: string; module: string; title: string; text: string; reproduction: string; log: string; release: string; product: string };

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const fp = (...parts: string[]) => `product-bug:upgrade-${parts.map(slug).filter(Boolean).join("-")}`;
const cut = (s: string) => (s.length > LINE_MAX ? `${s.slice(0, LINE_MAX - 1)}…` : s);
type Tier = "official" | "local" | "third-party";
const Tiers = z.enum(["official", "local", "third-party"]);

/**
 * The import report's reason as a class: its own words can echo what legacy held (a value, a profile line, a key), so only
 * the kind of reason leaves the install, never the text.
 */
function reasonOf(why: string): string {
  if (/no module declares|no module of this name|no schedule of this key|no such tool/.test(why)) return "the new core has nothing of this name";
  if (/not carried|dropped|not imported|stopped/.test(why)) return "not carried";
  return "refused by the new core's check of it";
}
/** An official module's own load error with any quoted text taken out (a setting's value can sit in quotes). */
const loadError = (why: string) => cut(why.replace(/"[^"]*"|`[^`]*`|'[^']*'/g, "…"));

/** A problem per subject, its lines merged: the same fingerprint seen twice (two rows of one module) is one report. */
function group(items: { key: string; module: string; title: string; check: string; line: string }[]): Problem[] {
  const out = new Map<string, Problem>();
  for (const i of items) {
    const p = out.get(i.key) ?? { fingerprint: i.key, module: i.module, title: i.title, check: i.check, lines: [] };
    if (!p.lines.includes(i.line)) p.lines.push(i.line);
    out.set(i.key, p);
  }
  return [...out.values()].map((p) => ({ ...p, lines: p.lines.length > LINES ? [...p.lines.slice(0, LINES), `and ${p.lines.length - LINES} more`] : p.lines }));
}

type Q = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;
type Decl = (key: string) => string | undefined;

/**
 * Enabled official modules refused at load: their code is the product's, so the error is filed. An official name a local or
 * third-party folder claims is that folder's problem instead (its reason names the folder), told to the owner, never filed.
 */
async function refusedModules(q: Q, ws: WorkspaceId): Promise<Problem[]> {
  const rows = await q("select name, why from core.modules where workspace_id = $1 and enabled and state = 'refused' and tier = 'official' order by name", [ws]);
  return group(rows.filter((r) => reservedNameClaim(String(r.why ?? "")) === undefined).map((r) => {
    const name = String(r.name);
    return { key: fp("module", name), module: name, title: `Upgrade: the ${name} module is refused at load`, check: "the loaded modules (core.modules) after the update", line: loadError(String(r.why)) };
  }));
}

type OwnerRefusal = { name: string; tier: Tier; why: string; reserved: boolean };
/**
 * Enabled local and third-party modules refused at load, and official names a local or third-party module uses: the
 * owner's to hear, never the product repo's.
 */
async function refusedOtherModules(q: Q, ws: WorkspaceId): Promise<OwnerRefusal[]> {
  const rows = await q("select name, tier, why from core.modules where workspace_id = $1 and enabled and state = 'refused' order by name", [ws]);
  return rows.flatMap((r): OwnerRefusal[] => {
    const name = String(r.name);
    const why = String(r.why ?? "");
    const tier = Tiers.parse(r.tier);
    if (tier !== "official") return [{ name, tier, why, reserved: false }];
    const claim = reservedNameClaim(why);
    return claim ? [{ name, tier: claim.tier, why, reserved: true }] : [];
  });
}

/** The cutover's import report, on the release the cutover opened: what legacy had that was not carried as legacy ran it. */
async function cutoverRows(q: Q, ws: WorkspaceId, c: { decl: Decl; tiers: Map<string, Tier>; agents: Map<string, string>; connections: Map<string, string> }): Promise<Problem[]> {
  const { decl, tiers, agents, connections } = c;
  const rows = await q("select kind, ref, why from cutover.report where workspace_id = $1 and kind = any($2) order by kind, ref", [ws, CUTOVER_KINDS]);
  const official = (m: string | undefined) => (m && tiers.get(m) === "official" ? m : undefined);
  const items = [];
  for (const r of rows) {
    const kind = String(r.kind);
    const ref = String(r.ref);
    const why = String(r.why);
    if (BY_DESIGN.some((re) => re.test(why))) continue;
    const check = "the cutover's import report (cutover.report) on the release the cutover opened";
    if (kind === "setting") {
      // A declared setting names its module; a key no module declares is the install's own word and is not told.
      const m = official(decl(ref));
      items.push({ key: fp("setting", m ?? "undeclared"), module: m ?? "kernel", title: `Upgrade: legacy settings${m ? ` of ${m}` : ""} not carried by the cutover`, check, line: m ? `${ref}: ${reasonOf(why)}` : "legacy settings no module of the new core declares were not carried" });
    } else if (kind === "grant") {
      // `agent:connection` (a refused save) or `agent:connection.tool`: named only when the agent and the connection are official.
      const [agent = "", target = ""] = ref.split(":");
      const m = official(agents.get(agent));
      const named = m && official(connections.get(target.split(".")[0] ?? ""));
      // A legacy tool with no name in the new core: a retired connection (legacy's task bridge) is by design; a connection the
      // core still has is a rename the import missed.
      if (UNKNOWN_TOOL.test(why) && !official(connections.get(target.split(".")[0] ?? ""))) continue;
      items.push({ key: fp("grant", m ?? "local"), module: m ?? "kernel", title: `Upgrade: legacy grants${m ? ` of ${m}` : ""} not carried by the cutover`, check, line: named ? `${cut(ref)}: ${reasonOf(why)}` : m ? `${agent}: a grant on a connection of another tier was not carried` : "an agent of a local module lost a grant" });
    } else if (kind === "schedule") {
      const m = official(ref.split(".")[0]) ?? official([...tiers.keys()].find((x) => ref.startsWith(`${x}.`)));
      items.push({ key: fp("schedule", m ?? "legacy"), module: m ?? "kernel", title: `Upgrade: legacy routines${m ? ` of ${m}` : ""} not carried by the cutover`, check, line: m ? `${ref}: ${reasonOf(why)}` : "a legacy routine with no module-qualified key was not carried" });
    } else if (kind === "module") {
      const m = official(ref);
      items.push({ key: fp("module-carry", m ?? "other"), module: m ?? "kernel", title: `Upgrade: a legacy module${m ? ` (${m})` : ""} was not carried as legacy ran it`, check, line: m ? reasonOf(why) : "a module legacy ran has no counterpart in the new core" });
    } else if (kind === "local_module") {
      items.push({ key: fp("local-module-port"), module: "kernel", title: "Upgrade: a local module could not be ported by the cutover", check, line: "a local module the cutover could not port" });
    } else {
      // module-store, module-table, module-work: the module's own legacy import stopped short.
      const m = official(ref.match(/^(?:data\/modules\/)?([a-z][a-z0-9-]*)[./:]/)?.[1]);
      items.push({ key: fp("import", m ?? "local"), module: m ?? "kernel", title: `Upgrade: ${m ? `the ${m} module's` : "a module's"} legacy data was not fully imported`, check, line: m ? `${kind}: ${reasonOf(why)}` : `${kind}: a local module's legacy data` });
    }
  }
  return group(items);
}

/** A connection connected when the last release last looked (`before`, the baseline) and not connected now. */
async function brokenConnections(q: Q, ws: WorkspaceId, before: string[]): Promise<Problem[]> {
  const rows = await q(
    `select c.name, c.status, m.tier, c.module from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module
      where c.workspace_id = $1 and c.status in ('problem', 'needs_connect') and not c.optional and m.enabled and m.state = 'loaded' and c.name = any($2) order by c.name`,
    [ws, before],
  );
  return group(rows.map((r) => {
    const official = r.tier === "official";
    const name = official ? String(r.name) : String(r.tier);
    return { key: fp("connection", name), module: official ? String(r.module) : "kernel", title: `Upgrade: the ${official ? `${name} connection` : `a ${name} module's connection`} stopped working`, check: "the connections connected under the release before (core.upgrade_baseline) against their status now", line: `${official ? name : "a connection"}: connected before the update, ${String(r.status).replace("_", " ")} after it` };
  }));
}

/** A schedule that should run (not paused, its agent on, its needed connections connected) whose next slot passed two hours ago. */
async function stuckSchedules(q: Q, ws: WorkspaceId, now: Date): Promise<Problem[]> {
  const rows = await q(
    `select s.key, s.module, m.tier from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       left join core.modules m on m.workspace_id = s.workspace_id and m.name = s.module
      where s.workspace_id = $1 and not s.paused and a.enabled and s.cron is not null and s.next_at < $2
        and not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected'))
      order by s.key`,
    [ws, new Date(now.getTime() - 2 * 3_600_000)],
  );
  return group(rows.map((r) => {
    const official = r.tier === "official";
    const m = official ? String(r.module) : "local";
    return { key: fp("schedule-stuck", m), module: official ? m : "kernel", title: `Upgrade: ${official ? `${m}'s` : "a local"} routines stopped firing`, check: "each schedule that should run (not paused, agent on, needs connected) and its next slot (core.schedules.next_at)", line: official ? `${String(r.key)}: its next slot is more than two hours past` : "a local routine's next slot is more than two hours past" };
  }));
}

/** Five or more failed or refused runs of one kind in one module since the release opened. */
async function failedRuns(q: Q, ws: WorkspaceId, opened: Date): Promise<Problem[]> {
  const rows = await q(
    `select a.module, m.tier, t.state, t.why, count(*)::int as n from core.attempts t join core.agents a on a.workspace_id = t.workspace_id and a.id = t.agent_id
       left join core.modules m on m.workspace_id = t.workspace_id and m.name = a.module
      where t.workspace_id = $1 and t.state in ('failed', 'refused') and t.started_at >= $2 group by 1, 2, 3, 4`,
    [ws, opened],
  );
  const counts = new Map<string, { module: string; official: boolean; code: string; n: number }>();
  for (const r of rows) {
    const why = String(r.why ?? "");
    // A refusal's why is the kernel's own code; a failure's text is not told, only that the harness or the run failed.
    const code = r.state === "refused" ? (/^[a-z][a-z_]{2,40}$/.test(why) ? why : "refused") : /^harness_failed\b/.test(why) ? "harness_failed" : "failed";
    if (NOT_A_DEFECT.has(code) || why === "stopped by the owner") continue;
    const official = r.tier === "official";
    // Counted per real module; a local or third-party one is named only by its tier once it passes the threshold.
    const k = `${String(r.module)}\0${code}`;
    const c = counts.get(k) ?? { module: official ? String(r.module) : "local", official, code, n: 0 };
    c.n += Number(r.n);
    counts.set(k, c);
  }
  return group([...counts.values()].filter((c) => c.n >= RUN_FAILURES).map((c) => ({
    key: fp("runs", c.module, c.code), module: c.official ? c.module : "kernel",
    title: `Upgrade: ${c.official ? `${c.module}'s` : "a local module's"} runs keep ending ${c.code}`,
    check: "the runs (core.attempts) since the release opened, by module and how they ended",
    line: `${c.official ? "" : "a local module: "}${c.n} runs ended ${c.code} since the update`,
  })));
}

/** What the filer posts and the owner's link carries: the problem, the release and the official modules it ran. */
function compose(p: Problem, o: { release: string; product: string; modules: string[]; local: number; thirdParty: number }): ProblemBody {
  const others = [o.local ? `${o.local} local` : "", o.thirdParty ? `${o.thirdParty} third-party` : ""].filter(Boolean).join(", ");
  const text = [
    `AidenHQ's own check found this after an update to release ${o.release} (product ${o.product.slice(0, 12)}). It reports what its tables show, not a person's guess.`,
    p.lines.map((l) => `- ${l}`).join("\n"),
    `**Modules on:** ${o.modules.join(", ") || "none"}${others ? ` (plus ${others} modules, not named)` : ""}`,
  ].join("\n\n");
  const reproduction = `1. Update an install running these modules to release ${o.release}.\n2. Read ${p.check}.\n3. Expected: nothing listed. Actual: the lines below.`;
  return { fingerprint: p.fingerprint, module: p.module, title: p.title, text, reproduction, log: p.lines.join("\n"), release: o.release, product: o.product };
}

/** Everything the check sees now. `cutover`: the running release is the one the cutover opened (its report is read). */
async function collectProblems(store: Store, ws: WorkspaceId, o: { opened: Date; now: Date; cutover: boolean; decl: Decl; before: string[] }): Promise<{ scope: "release" | "cutover"; problem: Problem }[]> {
  const q: Q = async (sql, params) => (await store.pool.query(sql, params)).rows;
  const tiers = new Map((await q("select name, tier from core.modules where workspace_id = $1", [ws])).map((r) => [String(r.name), Tiers.parse(r.tier)]));
  const agents = new Map((await q("select key, module from core.agents where workspace_id = $1 and module is not null", [ws])).map((r) => [String(r.key), String(r.module)]));
  const connections = new Map((await q("select name, module from core.connections where workspace_id = $1", [ws])).map((r) => [String(r.name), String(r.module)]));
  // A connection is judged once the release has run half an hour: one still starting (an adapter being placed) is not broken.
  const settled = o.now.getTime() - o.opened.getTime() >= SETTLE_MS;
  const live = [...(await refusedModules(q, ws)), ...(settled ? await brokenConnections(q, ws, o.before) : []), ...(await stuckSchedules(q, ws, o.now)), ...(await failedRuns(q, ws, o.opened))];
  const cut = o.cutover ? await cutoverRows(q, ws, { decl: o.decl, tiers, agents, connections }) : [];
  return [...live.map((problem) => ({ scope: "release" as const, problem })), ...cut.map((problem) => ({ scope: "cutover" as const, problem }))];
}

/** A prefilled new-issue link for one problem, short enough to sit in a notice; it ends with the fingerprint the filer dedupes on. */
function issueLink(repo: string, b: Pick<ProblemBody, "fingerprint" | "title" | "text" | "reproduction">): string {
  const mark = `\n\nFingerprint: ${b.fingerprint}`;
  const url = (body: string) => `https://github.com/${repo}/issues/new?title=${encodeURIComponent(b.title)}&body=${encodeURIComponent(body + mark)}`;
  let body = `${b.text}\n\n**Reproduction**\n\n${b.reproduction}`;
  while (url(body).length > LINK_MAX && body.length > 0) body = body.slice(0, Math.max(0, body.length - 100)).replace(/[\ud800-\udbff]$/, "");
  return url(body);
}

type ProblemDeps = { store: Store; ws: WorkspaceId; owner: OwnerNotice; decl: Decl; repo(): string; now(): Date };

/**
 * The check, run from the update loop while a release is healthy. Single-flight; any error is logged and the next tick tries
 * again, so it never holds or fails the update.
 */
export function upgradeProblems(d: ProblemDeps) {
  let running = false;
  let last = Number.NEGATIVE_INFINITY;
  const q = async (sql: string, params: unknown[]) => (await d.store.pool.query(sql, params)).rows;
  async function pass(release: string, product: string): Promise<void> {
    const opened = (await q("select at from core_meta.reopened where release = $1", [release]))[0]?.at;
    if (!(opened instanceof Date)) return;
    const now = d.now();
    const before = await baseline(release, opened);
    // After the first day nothing new is looked for; a problem found at its end is still told.
    if (now.getTime() - opened.getTime() > DAY_MS) return tell(release, now);
    // The cutover's report is read on the release it opened (the first one this database reopened), never again.
    const first = (await q("select release from core_meta.reopened order by at limit 1", []))[0]?.release;
    const cutover = first === release && (await q("select 1 from cutover.report where workspace_id = $1 limit 1", [d.ws])).length > 0;
    const found = await collectProblems(d.store, d.ws, { opened, now, cutover, decl: d.decl, before });
    if (found.length) {
      const mods = await q("select name, tier, version from core.modules where workspace_id = $1 and enabled and state = 'loaded' order by name", [d.ws]);
      const ctx = {
        release,
        product,
        modules: mods.filter((m) => m.tier === "official").map((m) => `${String(m.name)}@${String(m.version ?? "?")}`),
        local: mods.filter((m) => m.tier === "local").length,
        thirdParty: mods.filter((m) => m.tier === "third-party").length,
      };
      await d.store.tx(async (tx) => {
        for (const f of found) {
          const scope = f.scope === "cutover" ? "cutover" : release;
          const body = compose(f.problem, ctx);
          const fresh = await tx.query("insert into core.upgrade_problems (workspace_id, scope, fingerprint, body, at) values ($1, $2, $3, $4, $5) on conflict do nothing", [d.ws, scope, f.problem.fingerprint, JSON.stringify(body), now]);
          if (!fresh.rowCount) continue;
          const e = await append(tx, d.ws, { source: "core", sourceId: `upgrade.problem:${scope}:${f.problem.fingerprint}`, kind: "upgrade.problem", actor: { kind: "system" }, body });
          if ("position" in e) await tx.query("update core.upgrade_problems set position = $4 where workspace_id = $1 and scope = $2 and fingerprint = $3", [d.ws, scope, f.problem.fingerprint, e.position.toString()]);
        }
      });
    }
    // A refused local or third-party module (or one using an official name) is the install's own code: the owner hears it
    // once, never the product repo. Its loader text stays on its Modules page: a channel notice is a daily digest, not the
    // board alone, so the notice names the module and points there instead of carrying the text.
    for (const r of await refusedOtherModules(q, d.ws)) {
      const id = `local-module-refused:${r.name}:${createHash("sha256").update(r.why).digest("hex").slice(0, 16)}`;
      const text = r.reserved
        ? `The ${r.tier} module using the official name ${r.name} is refused at load after updating to ${release}: official names are reserved, so rename that module. No product issue was filed. Its reason is on the ${r.name} page in Modules.`
        : `The ${r.tier} module ${r.name} is refused at load after updating to ${release}. It is not part of AidenHQ, so no product issue was filed for it. Its own reason is on the ${r.name} page in Modules.`;
      await d.owner.once(id, text, "info");
    }
    if (now.getTime() - opened.getTime() >= SETTLE_MS) await lostSignIns(release, before, now);
    await tell(release, now);
  }
  /**
   * Each sign-in connected under the release before that needs connecting now: one alert while no page about it is queued or
   * delivered, and a later pass records a new one if the earlier send ended unknown. A connection that borrows another's
   * sign-in is told as its lender, so Slack and its user connection are one page. Skipped when the owner was already paged about
   * it (an agent's access page) since it last worked, or within the last day, for an optional extra (the fleet's, never the owner's), and for a connection the owner disconnected (its
   * last success cleared): that was their own word, not the update.
   */
  async function lostSignIns(release: string, before: string[], now: Date): Promise<void> {
    const rows = await q(
      `select coalesce(c.transport->'auth'->>'credential', c.name) as signin, max(c.last_ok_at) as last_ok from core.connections c
         join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module
        where c.workspace_id = $1 and c.status = 'needs_connect' and not c.optional and c.last_ok_at is not null and m.enabled and m.state = 'loaded' and c.name = any($2) group by 1 order by 1`,
      [d.ws, before],
    );
    for (const r of rows) {
      const signin = String(r.signin);
      const subject = needSubject(signin);
      const since = new Date(Math.max(r.last_ok instanceof Date ? r.last_ok.getTime() : 0, now.getTime() - DAY_MS));
      // The check and the record are one transaction on the sign-in's lock, shared with an agent's access page: whichever gets
      // there first is the one page. The id carries this pass's instant, so a later pass can record again after an unknown send.
      const subjects = await signinSubjects(d.store.pool, d.ws, signin);
      const text = `${signin} stopped working after the update to ${release}: it was connected before and needs connecting again now. Only you can sign in: Settings → Connections → ${signin} → Connect.`;
      await d.owner.once(`connection-lost:${release}:${signin}:${now.toISOString()}`, text, "alert", subject, {
        lock: signinPageKey(d.ws, signin),
        want: async (tx) => !(await pagedSince(tx, d.ws, subjects, since)),
      });
    }
  }
  /**
   * The connections connected now, kept for the next release, and the set the release before left (`before`): read once
   * when this release first runs, then held for its day. A first run of the check has none.
   */
  async function baseline(release: string, opened: Date): Promise<string[]> {
    const connected = (await q("select name from core.connections where workspace_id = $1 and status = 'connected' order by name", [d.ws])).map((r) => String(r.name));
    const Row = z.object({ release: z.string(), connected: z.array(z.string()), before: z.array(z.string()) });
    const prior = Row.optional().parse((await q("select release, connected, before from core.upgrade_baseline where workspace_id = $1", [d.ws]))[0]);
    // The first release the check runs on has no set kept: the connections whose last status before it opened said connected.
    const first = async () =>
      (await q(
        `select name from (select distinct on (e.body->>'connection') e.body->>'connection' as name, e.body->>'status' as status from events.log e
           where e.workspace_id = $1 and e.kind = 'connection.status' and e.body ? 'status' and e.at < $2 order by e.body->>'connection', e.position desc) x where status = 'connected'`,
        [d.ws, opened],
      )).map((r) => String(r.name));
    const before = !prior ? await first() : prior.release === release ? prior.before : prior.connected;
    await q(
      `insert into core.upgrade_baseline (workspace_id, release, connected, before) values ($1, $2, $3, $4)
       on conflict (workspace_id) do update set release = excluded.release, connected = excluded.connected, before = excluded.before, at = now()`,
      [d.ws, release, connected, before],
    );
    return before;
  }
  /** Problems of this release nobody filed within a few minutes: the owner gets each as a link, once. */
  async function tell(release: string, now: Date): Promise<void> {
    const rows = await q(
      `select p.scope, p.fingerprint, p.body from core.upgrade_problems p where p.workspace_id = $1 and (p.scope = $2 or p.scope = 'cutover') and not p.told and p.at <= $3
         and not exists (select 1 from events.log e where e.workspace_id = $1 and e.kind = 'call.outcome' and e.position > p.position and e.body->>'ref' = p.fingerprint and e.body->>'outcome' = 'delivered')
       order by p.at, p.fingerprint`,
      [d.ws, release, new Date(now.getTime() - FILE_WAIT_MS)],
    );
    if (!rows.length) return;
    const Body = z.object({ fingerprint: z.string(), title: z.string(), text: z.string(), reproduction: z.string() });
    const head = `AidenHQ found ${rows.length === 1 ? "a problem" : `${rows.length} problems`} after updating to ${release} and couldn't report ${rows.length === 1 ? "it" : "them"} to the AidenHQ team itself (GitHub isn't connected here). Open each link to file it; nothing in it names you or this install:`;
    // As many links as one notice holds; the rest in the next ones, all in this pass.
    for (let i = 0; i < rows.length; ) {
      let text = head;
      const shown: typeof rows = [];
      for (const r of rows.slice(i)) {
        const line = `\n\n- ${issueLink(d.repo(), Body.parse(r.body))}`;
        if (shown.length && text.length + line.length > NOTICE_MAX) break;
        text += line;
        shown.push(r);
      }
      i += shown.length;
      const id = createHash("sha256").update(shown.map((r) => `${String(r.scope)}:${String(r.fingerprint)}`).join("\n")).digest("hex").slice(0, 16);
      await d.owner.once(`upgrade-problems:${release}:${id}`, text);
      await d.store.pool.query("update core.upgrade_problems set told = true where workspace_id = $1 and (scope, fingerprint) in (select * from unnest($2::text[], $3::text[]))", [d.ws, shown.map((r) => String(r.scope)), shown.map((r) => String(r.fingerprint))]);
    }
  }
  return {
    /** One pass for the running, healthy release; a pass already running is not doubled. */
    async run(release: string, product: string): Promise<void> {
      const t = d.now().getTime();
      if (running || t - last < PASS_MS) return;
      running = true;
      last = t;
      try {
        await pass(release, product);
      } catch (e) {
        console.error("upgrade check: pass failed", e);
      } finally {
        running = false;
      }
    },
  };
}

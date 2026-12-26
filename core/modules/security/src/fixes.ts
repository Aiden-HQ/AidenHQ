// One fix task per place (an image by its name, across its digests; else the target; `follow_ups.target` holds it), kept in step with its confirmed findings. What a verdict or a scan changes is owed in its own
// transaction (`follow_ups`); the work pass files, updates or closes the task and forgets the debt only once the task shows the
// revision it was told, so a crash or a lost effect is asked again under the same key and never makes a second task.
import { text, z, type Effect, type HostApi } from "@aidenhq/core-sdk";
import { readMaintainedRepos } from "@aidenhq/core-sdk/official";
import { EXPLOITED } from "./exploited.ts";
import { imageFix, imageNote } from "./image-source.ts";
import { placeOf } from "./settle.ts";

type Query = HostApi["db"]["query"];
type Owed = { target: string; whose: string; news: string | null };
// Where a target's task is: the fleet's, the fleet's change that may not be a pull request (the owner's, privately), or the owner's decision.
type Route = "fleet" | "private" | "owner";

const PASS = 50;
// A task's body shows this many changes, this many findings of each and this much of why; the rest are counted. It stays readable, and under what a task may hold.
const CHANGES = 25;
const LISTED = 5;
const REASON = 300;
const FIX = "security:fix:";
const keyOf = (route: Route, target: string): string => `${FIX}${route}:${target}`;

/** Owes each task a new look, with what is new for its holder. In the caller's transaction. */
export async function owe(q: Query, owed: Owed[]): Promise<void> {
  for (const o of owed) {
    await q(
      `insert into follow_ups (target, whose, news) values ($1, $2, $3)
       on conflict (target, whose) do update set rev = excluded.rev, news = concat_ws(E'\\n', follow_ups.news, excluded.news)`,
      [o.target, o.whose, o.news],
    );
  }
}

const owedOf = (rows: Record<string, unknown>[], news: (r: Record<string, unknown>) => string | null = () => null): Owed[] => rows.map((r) => ({ target: text(r.target), whose: text(r.whose), news: news(r) }));

/** What a scan pass changed for the fix tasks: a resolved finding leaves its task, one whose target left the scan stays, unproven. In the pass's transaction. */
export async function oweScanned(q: Query): Promise<void> {
  await owe(q, owedOf((await q(
    `with gone as (update findings set fix = null, fix_change = null where fix is not null and not present and out_of_scope_reason is null returning place, old.fix as whose)
     select distinct place as target, whose from gone`,
  )).rows));
  const left = (await q("select distinct place as target, target as scanned, fix as whose, out_of_scope_reason as why from findings where fix is not null and out_of_scope_reason is not null and changed_at = now()")).rows;
  await owe(q, owedOf(left, (r) => `${text(r.scanned)} left the scan, which proves no fix: ${text(r.why)}.`));
}

/** An image replaced by one scanned in the same pass: what the new one still reports, unless it was judged not affected there, keeps its fix; the rest is fixed. In the pass's transaction. */
export async function replaced(q: Query, from: string, to: string): Promise<void> {
  await owe(q, owedOf((await q(
    `with moved as (
       update findings n set fix = o.fix, fix_change = o.fix_change from findings o
        where o.target = $1 and o.fix is not null and n.target = $2 and n.present and n.fix is null and n.verdict is distinct from 'not-affected' and (n.package, n.version, n.vuln_id) = (o.package, o.version, o.vuln_id)
       returning n.place, n.fix as whose),
     gone as (update findings set fix = null, fix_change = null where target = $1 and fix is not null returning place, old.fix as whose)
     select place as target, whose from moved union select place, whose from gone`,
    [from, to],
  )).rows));
}

const Settings = z.record(z.string(), z.object({ value: z.unknown() }).optional());

type Policy = (repo: string) => boolean;
/** Whether a security fix to a repository may be a pull request, by the publish gate's own rule: its Maintainer entry's word, else the fleet's own org. Undefined when the settings can't be read now. */
async function policyOf(ctx: HostApi): Promise<Policy | undefined> {
  try {
    const listed = await readMaintainedRepos(ctx);
    const org = Settings.parse(await ctx.host("settings.read", { keys: ["github_fleet_org"] })).github_fleet_org?.value;
    const orgs = ["local", ...(typeof org === "string" && org ? [org.toLowerCase()] : [])];
    return (repo) => listed.find((x) => x.repo.toLowerCase() === repo.toLowerCase())?.security_prs ?? orgs.includes(repo.split("/")[0]?.toLowerCase() ?? "");
  } catch (e) {
    console.error(`security: fix tasks wait, as where security fixes may be pull requests can't be read: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/** The repository a target's fix lands in: the one its scan read, or the product's for an image this release builds or pins. */
async function repoOf(ctx: HostApi, target: string): Promise<string | undefined> {
  if (target.startsWith("image:")) {
    const { kind } = imageFix(target);
    if (kind !== "built" && kind !== "pinned") return undefined;
    const product = Settings.parse(await ctx.host("settings.read", { keys: ["github_product_repo"] })).github_product_repo?.value;
    return typeof product === "string" && product ? product : undefined;
  }
  return text((await ctx.db.query("select repo from scans where target = $1 or $1 = any(also) order by id desc limit 1", [target])).rows[0]?.repo) || undefined;
}

/** A repository or an app is always scanned from a repository: with none on record, whether its fix may reach GitHub is not known now. */
const unplaced = (target: string, repo: string | undefined): boolean => !repo && /^(repo|app):/.test(target);

type Task = { title: string; body: string; priority: "urgent" | "high" | "medium" };
function taskFor(target: string, route: Route, findings: Record<string, unknown>[], repo: string | undefined): Task {
  const lead = route === "owner"
    ? "Each change below needs your decision."
    : route === "private"
      ? `${repo} takes no security fix pull requests, so nothing here was put on GitHub. The change is yours to make.`
      : `See every finding below fixed${repo ? ` in ${repo}` : ""}.`;
  // One paragraph a change: why, and the findings it clears, exploited first.
  const changes = new Map<string, Record<string, unknown>[]>();
  for (const f of findings) changes.set(text(f.fix_change), [...(changes.get(text(f.fix_change)) ?? []), f]);
  const paragraph = ([change, fs]: [string, Record<string, unknown>[]]): string => {
    const why = text(fs[0]?.verdict_reason);
    const lines = fs.slice(0, LISTED).map((f) => `- ${text(f.severity)} ${text(f.vuln_id)}${f.exploited === true ? " (exploited)" : ""}: ${text(f.package)} ${text(f.version)}${text(f.fixed_version) ? `, fixed in ${text(f.fixed_version)}` : ""}${f.present === true ? "" : " (its target left the scan)"} ${text(f.url)}`.trimEnd().slice(0, 500));
    return [`**${change}**`, why.length > REASON ? `${why.slice(0, REASON)}…` : why, ...lines, fs.length > LISTED ? `- and ${fs.length - LISTED} more` : ""].filter(Boolean).join("\n");
  };
  const more = changes.size - CHANGES;
  return {
    title: `${{ owner: "Security decision", private: "Private security fix", fleet: "Security fix" }[route]}: ${target}`.slice(0, 200),
    body: [
      `${lead} The scan closes this task once it no longer finds any of them.`,
      target.startsWith("image:") ? imageNote(target) : "",
      ...[...changes].slice(0, CHANGES).map(paragraph),
      `${more > 0 ? `And ${more} more changes. ` : ""}Every finding with its full evidence: src_security.findings where target in (${[...new Set(findings.filter((f) => f.present === true).map((f) => `'${text(f.target)}'`))].slice(0, LISTED).join(", ") || `'${target}'`}) and present.`,
    ].filter(Boolean).join("\n\n"),
    priority: findings.some((f) => f.exploited === true) ? "urgent" : findings.some((f) => f.severity === "critical") ? "high" : "medium",
  };
}

type Found = Awaited<ReturnType<typeof tasksOf>>;
const tasksOf = async (ctx: HostApi, target: string, routes: Route[]) => (await ctx.host("tasks.find", { keys: routes.map((r) => keyOf(r, target)) })).tasks;
const isOpen = (tasks: Found, key: string): boolean => tasks.some((t) => (t.status === "open" || t.status === "waiting_owner") && t.filings.some((f) => f.key === key));

/** Owes a target whose open task is no longer where its fix goes, as its repository's setting changed since. */
async function oweMoved(ctx: HostApi, policy: Policy): Promise<void> {
  const targets = (await ctx.db.query("select distinct place as target from findings f where fix = 'fleet' and not exists (select 1 from follow_ups o where o.target = f.place and o.whose = f.fix)")).rows;
  for (const { target: t } of targets) {
    const target = text(t);
    const repo = await repoOf(ctx, target);
    if (unplaced(target, repo)) continue;
    const wrong: Route = !repo || policy(repo) ? "private" : "fleet";
    if (isOpen(await tasksOf(ctx, target, [wrong]), keyOf(wrong, target))) await owe(ctx.db.query, [{ target, whose: "fleet", news: null }]);
  }
}

/** The work pass: what each owed fix task needs now. */
export async function fileFixes(ctx: HostApi, position: string): Promise<Effect[]> {
  const q = ctx.db.query;
  const out: Effect[] = [];
  const policy = await policyOf(ctx);
  if (policy) await oweMoved(ctx, policy);
  for (const r of (await q("select target, whose, rev::text as rev, news from follow_ups order by rev limit $1", [PASS])).rows) {
    const target = text(r.target);
    const routes: Route[] = r.whose === "owner" ? ["owner"] : ["fleet", "private"];
    const tasks = await tasksOf(ctx, target, routes);
    const findings = (await q(`select f.*, ${EXPLOITED} as exploited from findings f where f.place = $1 and f.fix = $2 order by exploited desc, array_position(array['critical', 'high', 'medium', 'low'], f.severity), f.package, f.vuln_id`, [target, r.whose])).rows;
    const repo = await repoOf(ctx, target);
    // Not knowing whether the finding may reach GitHub, it waits for the next pass; so does an earlier digest's task, which its image's own replaces.
    if ((findings.length || placeOf(target) !== target) && r.whose === "fleet" && (unplaced(target, repo) || (repo && !policy))) continue;
    const route: Route = r.whose === "owner" ? "owner" : repo && policy && !policy(repo) ? "private" : "fleet";
    const key = keyOf(route, target);
    const stale = routes.filter((x) => (x !== route || !findings.length) && isOpen(tasks, keyOf(x, target)));
    // Told already, or nothing left to tell. A verdict since then moved `rev`, and stays owed.
    if (!stale.length && (!findings.length || tasks.some((t) => t.filings.some((f) => f.key === key && f.evidence?.rev === r.rev)))) {
      await q("delete from follow_ups where target = $1 and whose = $2 and rev = $3::bigint", [target, r.whose, r.rev]);
      continue;
    }
    for (const x of stale) {
      out.push({ position, kind: "close_keyed", key: keyOf(x, target), ...(findings.length
        ? { as: "cancelled", body: `Moved: whether ${repo} takes security fix pull requests changed, so this fix has a new task.` }
        : placeOf(target) !== target
          ? { as: "cancelled", body: `Replaced: ${placeOf(target)} has one fix task across its releases now. What you noted here is still worth reading there.` }
          : { as: "done", body: "The scan no longer finds anything this task covered here." }) });
    }
    if (!findings.length) continue;
    const open = isOpen(tasks, key);
    const task = taskFor(target, route, findings, repo);
    const news = text(r.news).slice(0, 4_000);
    // First the news on a task that is open already: a new one says it all in its body.
    if (open && news) out.push({ position, kind: "comment_marked", markers: [key], body: news });
    out.push({ position, kind: "create_task", ...(route === "fleet" ? { agent: "security-watch" } : { owner: true }), ...task, key, reconcile: true, evidence: { rev: r.rev }, labels: ["security"] });
    if (route !== "fleet" && !open) out.push({ position, kind: "notify", notice: { kind: route === "owner" ? "decision" : "info", text: `${task.title}. The task on your board has the evidence and what to do.`, dedupe_key: `${FIX}${r.rev}` } });
  }
  return out;
}

/** The kernel's question whether something still wakes a task: a fix task waits for the scan that closes it. */
export async function waits(input: unknown, ctx: HostApi): Promise<{ armed: boolean }> {
  const { tasks } = await ctx.host("tasks.find", { task: z.object({ task: z.string() }).parse(input).task });
  return { armed: tasks.some((t) => t.filings.some((f) => f.key.startsWith(FIX))) };
}

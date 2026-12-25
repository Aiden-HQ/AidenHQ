// One fix task per target, kept in step with its confirmed findings. What a verdict or a scan changes is owed in its own
// transaction (`follow_ups`); the work pass files, updates or closes the task and forgets the debt only once the task shows the
// revision it was told, so a crash or a lost effect is asked again under the same key and never makes a second task.
import { isMap, text, z, type Effect, type HostApi } from "@aidenhq/core-sdk";
import { EXPLOITED } from "./exploited.ts";
import { imageFix, imageNote } from "./image-source.ts";

type Query = HostApi["db"]["query"];
type Owed = { target: string; whose: string; news: string | null };

const PASS = 50;
// A task's body shows this many changes, this many findings of each and this much of why; the rest are counted. It stays readable, and under what a task may hold.
const CHANGES = 25;
const LISTED = 5;
const REASON = 300;
const FIX = "security:fix:";
const keyOf = (o: Pick<Owed, "target" | "whose">): string => `${FIX}${o.whose}:${o.target}`;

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

/** What a scan pass changed for the fix tasks: a resolved finding leaves its task, one whose target left the scan stays, unproven. In the pass's transaction. */
export async function oweScanned(q: Query): Promise<void> {
  const resolved = (await q("update findings set fix = null, fix_change = null where fix is not null and not present and out_of_scope_reason is null returning target, old.fix as whose")).rows;
  const left = (await q("select distinct target, fix as whose, out_of_scope_reason as why from findings where fix is not null and out_of_scope_reason is not null and changed_at = now()")).rows;
  const tasks = new Map(resolved.map((r) => [`${text(r.whose)} ${text(r.target)}`, { target: text(r.target), whose: text(r.whose), news: null }]));
  await owe(q, [...tasks.values(), ...left.map((r) => ({ target: text(r.target), whose: text(r.whose), news: `${text(r.target)} left the scan, which proves no fix: ${text(r.why)}.` }))]);
}

const Listed = z.object({ repos: z.array(z.looseObject({ repo: z.string(), security_prs: z.boolean() })) });
const Settings = z.record(z.string(), z.object({ value: z.unknown() }).optional());

/** Whether a security fix to a repository may be a pull request, by the kernel's own rule: its Maintainer entry's word, else the fleet's own org. Undefined when that can't be read now. */
async function prsOpen(ctx: HostApi, repo: string): Promise<boolean | undefined> {
  const r = await ctx.tools.call("github", "github_maintained_repos", {}).catch(() => undefined);
  const answer = isMap(r) ? r : {};
  const unconnected = answer.kind === "refused" && (answer.code === "not_connected" || answer.code === "unknown_account");
  const listed = Listed.safeParse(unconnected ? { repos: [] } : answer.result);
  if (!listed.success) return undefined;
  const org = Settings.parse(await ctx.host("settings.read", { keys: ["github_fleet_org"] })).github_fleet_org?.value;
  const own = repo.split("/")[0]?.toLowerCase();
  return listed.data.repos.find((x) => x.repo.toLowerCase() === repo.toLowerCase())?.security_prs ?? (own === "local" || (typeof org === "string" && own === org.toLowerCase()));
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

type Task = { title: string; body: string; priority: "urgent" | "high" | "medium" };
function taskFor(o: Owed, findings: Record<string, unknown>[], at: { repo: string | undefined; private: boolean }): Task {
  const lead = o.whose === "owner"
    ? "Each change below needs your decision."
    : at.private
      ? `${at.repo} takes no security fix pull requests, so nothing here was put on GitHub. The change is yours to make.`
      : `See every finding below fixed${at.repo ? ` in ${at.repo}` : ""}.`;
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
    title: `${o.whose === "owner" ? "Security decision" : at.private ? "Private security fix" : "Security fix"}: ${o.target}`.slice(0, 200),
    body: [
      `${lead} The scan closes this task once it no longer finds any of them.`,
      o.target.startsWith("image:") ? imageNote(o.target) : "",
      ...[...changes].slice(0, CHANGES).map(paragraph),
      `${more > 0 ? `And ${more} more changes. ` : ""}Every finding with its full evidence: src_security.findings where target = '${o.target}' and verdict = 'confirmed'.`,
    ].filter(Boolean).join("\n\n"),
    priority: findings.some((f) => f.exploited === true) ? "urgent" : findings.some((f) => f.severity === "critical") ? "high" : "medium",
  };
}

/** The work pass: what each owed fix task needs now. */
export async function fileFixes(ctx: HostApi, position: string): Promise<Effect[]> {
  const q = ctx.db.query;
  const out: Effect[] = [];
  for (const r of (await q("select target, whose, rev::text as rev, news from follow_ups order by rev limit $1", [PASS])).rows) {
    const o: Owed = { target: text(r.target), whose: text(r.whose), news: text(r.news).slice(0, 4_000) || null };
    const key = keyOf(o);
    const { tasks } = await ctx.host("tasks.find", { keys: [key] });
    const open = tasks.some((t) => t.status === "open" || t.status === "waiting_owner");
    const findings = (await q(`select f.*, ${EXPLOITED} as exploited from findings f where f.target = $1 and f.fix = $2 order by exploited desc, array_position(array['critical', 'high', 'medium', 'low'], f.severity), f.package, f.vuln_id`, [o.target, o.whose])).rows;
    // Told already, or nothing left to tell. A verdict since then moved `rev`, and stays owed.
    if (findings.length ? tasks.some((t) => t.filings.some((f) => f.key === key && f.evidence?.rev === r.rev)) : !open) {
      await q("delete from follow_ups where target = $1 and whose = $2 and rev = $3::bigint", [o.target, o.whose, r.rev]);
      continue;
    }
    if (!findings.length) {
      out.push({ position, kind: "close_keyed", key, as: "done", body: "Every finding this task covered is resolved." });
      continue;
    }
    const repo = await repoOf(ctx, o.target);
    const prs = repo && o.whose === "fleet" ? await prsOpen(ctx, repo) : true;
    // Not knowing whether the finding may reach GitHub, it waits for the next pass.
    if (prs === undefined) continue;
    const owners = o.whose === "owner" || !prs;
    const task = taskFor(o, findings, { repo, private: !prs });
    // First the news on a task that is open already: a new one says it all in its body.
    if (open && o.news) out.push({ position, kind: "comment_marked", markers: [key], body: o.news });
    out.push({ position, kind: "create_task", ...(owners ? { owner: true } : { agent: "security-watch" }), ...task, key, reconcile: true, evidence: { rev: r.rev }, labels: ["security"] });
    if (owners && !open) out.push({ position, kind: "notify", notice: { kind: o.whose === "owner" ? "decision" : "info", text: `${task.title}. The task on your board has the evidence and what to do.`, dedupe_key: key.slice(0, 200) } });
  }
  return out;
}

/** The kernel's question whether something still wakes a task: a fix task waits for the scan that closes it. */
export async function waits(input: unknown, ctx: HostApi): Promise<{ armed: boolean }> {
  const { tasks } = await ctx.host("tasks.find", { task: z.object({ task: z.string() }).parse(input).task });
  return { armed: tasks.some((t) => t.filings.some((f) => f.key.startsWith(FIX))) };
}

import { deliverBatch, z, type HostApi } from "@aidenhq/core-sdk";
import { parseRef, ref, Refused, splitRepo, type GitHub } from "./client.ts";
import { feedWatches } from "./source-op.ts";
import { queueMerges } from "./churn-pass.ts";
import { read, type Ctx, type Read } from "./tool.ts";
import { onProblemOutcome } from "./upgrade.ts";

// `github_wait`: the task waits for a pull request or issue to close (a merge is a close), for a commit to reach the default
// branch, or (`until: "deployed"`) for the live deploy to carry a commit or a merged pull request. The feed event that ends it (a
// close, or the default branch's move that brought the commit) comes to `onWait`, which comments on the task with what
// happened: that comment wakes its agent, as any comment does. A wait on something already done answers at once and arms
// nothing; one on a repo the change feed does not watch is refused, since nothing would report it.
//
// A deployed wait: the kernel's `deploy.settled` event (a release running and healthy, with its product commit) is the only word
// of a deploy, and a subscriber has no credentialed read, so the check that a product carries a commit happens at arming. A wait
// whose commit is on the default branch (or whose pull request merged) is `ready`, and each settled deploy wakes it once with the
// release (`onDeploy`): the agent asks again, and the answer is then exact (carried, or armed for the next deploy).

type Item = { state: string; state_reason?: string | null; pull_request?: unknown };
type Seen = { merged: boolean; reason?: string | null | undefined; pr: boolean };
type Live = { repo: string; release: string; product: string };
type Query = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;

const short = (sha: string) => sha.slice(0, 7);
const landed = (repo: string, sha: string) => `GitHub: ${sha} is on ${repo}'s default branch.`;
const said = (repo: string, n: number, s: Seen) => `GitHub: ${repo}#${n} ${s.pr ? (s.merged ? "merged" : "closed without merging") : `closed (${s.reason || "closed"})`}.`;
const carries = (l: Live, sha: string) => `${sha} is live: release ${l.release} (product ${short(l.product)}) carries it.`;
const neverDeployed = (full: string, n: number) => `GitHub: ${full}#${n} closed without merging, so no deploy will carry it.`;
const wakeText = (release: string, product: string, repo: string, ref: string) => `GitHub: release ${release} (product ${short(product)}) is live on ${repo}. Ask github_wait again for ${ref} with until "deployed" to learn whether it carries it.`;

/** Whether `sha` is in `tip`'s history (GitHub's compare: the tip is ahead of it, or is it). */
async function contains(gh: GitHub, repo: string, sha: string, tip: string): Promise<boolean> {
  const c = await gh.get<{ status: string }>(`/repos/${repo}/compare/${sha}...${tip}`);
  return c.status === "ahead" || c.status === "identical";
}

/**
 * One arming: `arm` inserts the wait (true when the row is new), then `look` runs again, since an end that came between the
 * first read and the row would find no wait. A look that finds it ended, or fails, removes a row this call made: a failed look
 * leaves nothing armed and the call fails whole. Arming again changes nothing: a wait the task already held stays.
 */
async function armThenLook(arm: () => Promise<boolean>, unarm: () => Promise<unknown>, look: () => Promise<string | undefined>): Promise<{ fresh: boolean; after?: string }> {
  const fresh = await arm();
  const after = await look().catch(async (err: unknown) => {
    if (fresh) await unarm();
    throw err;
  });
  if (after && fresh) await unarm();
  return { fresh, ...(after ? { after } : {}) };
}

export const waitReads: Record<string, Read> = {
  github_wait: read(
    "Record that this task waits on GitHub, so it isn't left idle: for a pull request or issue to close or merge (its URL, or owner/repo#number), a commit to land on the repository's default branch (`repo` and `sha`), or (`until: \"deployed\"`) for the live deploy to carry a commit or a merged pull request: you run again on this task when it does, with a comment saying which. If it already does, the answer says so now and nothing is armed (this is also how to ask whether a commit is live). Only the repository that deploys here can be waited on for a deploy, and only an install that updates itself has deploys. A repo the change feed does not watch is refused unless you wait for a deploy; read it again on a reminder (remind_at) there. A wait on another task finishing is task_block, a question is ask, and a comment or a notice never substitutes for an armed wait. After arming, end your turn.",
    z.object({ ...ref, sha: z.string().regex(/^[0-9a-fA-F]{7,40}$/, "sha is a commit, 7 to 40 hex characters").transform((s) => s.toLowerCase()).optional(), until: z.literal("deployed").optional() }),
    async (a, { gh, ctx }) => {
      const task = ctx.call.ref?.task;
      if (!task) throw new Error("github_wait waits a task: call it from a task's run");
      const sha = a.sha;
      const r = sha ? { ...splitRepo(a.repo ?? ""), number: 0 } : (({ owner, repo, number }) => ({ owner, name: repo, number }))(parseRef(a));
      const full = `${r.owner}/${r.name}`;
      const key = full.toLowerCase();
      if (a.until === "deployed") return armDeployed({ full, key, ...(sha ? { sha } : { number: r.number }) }, { gh, ctx }, task);
      const watched = await feedWatches(gh, ctx, full);
      const what = sha ? `${full}@${sha}` : `${full}#${r.number}`;
      if (!watched) throw new Refused(`the change feed does not watch ${full}, so nothing would wake this task: read ${what} again at a time you pick (remind_at), or add the repo to the GitHub connection's repos.`);
      const look = async (): Promise<string | undefined> => {
        if (sha) {
          const repo = await gh.get<{ default_branch: string }>(`/repos/${full}`);
          return (await contains(gh, full, sha, repo.default_branch)) ? landed(full, sha) : undefined;
        }
        const item = await gh.get<Item>(`/repos/${full}/issues/${r.number}`);
        if (item.state !== "closed") return undefined;
        const pr = item.pull_request ? await gh.get<{ merged?: boolean }>(`/repos/${full}/pulls/${r.number}`) : undefined;
        return said(full, r.number, { merged: pr?.merged === true, reason: item.state_reason, pr: Boolean(item.pull_request) });
      };
      const before = await look();
      if (before) return { armed: false, now: before };
      const { after } = await armThenLook(
        async () =>
          (sha
            ? await ctx.db.query("insert into task_sha_waits (task, repo, sha) values ($1, $2, $3) on conflict (task, repo, sha) do nothing returning task", [task, key, sha])
            : await ctx.db.query("insert into task_waits (task, repo, number) values ($1, $2, $3) on conflict (task, repo, number) do nothing returning task", [task, key, r.number])
          ).rowCount > 0,
        () =>
          sha
            ? ctx.db.query("delete from task_sha_waits where task = $1 and repo = $2 and sha = $3", [task, key, sha])
            : ctx.db.query("delete from task_waits where task = $1 and repo = $2 and number = $3", [task, key, r.number]),
        look,
      );
      if (after) return { armed: false, now: after };
      return { armed: true, now: `${what} ${sha ? "is not on the default branch yet" : "is open"}: this task runs again when it ${sha ? "lands there" : "closes or merges"}. End your turn.` };
    },
  ),
};

const liveDeploy = async (ctx: HostApi): Promise<Live | undefined> => {
  const r = (await ctx.db.query("select repo, release, product from live_deploy order by at desc limit 1", [])).rows[0];
  return r ? { repo: String(r.repo), release: String(r.release), product: String(r.product) } : undefined;
};

/** Arms (or answers) a deployed wait; the target is a commit, or a pull request (`number`). */
async function armDeployed(t: { full: string; key: string; sha?: string; number?: number }, { gh, ctx }: Ctx, task: string): Promise<{ armed: boolean; now: string }> {
  const live = await liveDeploy(ctx);
  // Only a settled deploy names the repository that deploys here; with none yet (an install that does not update itself, or
  // one that has not reported its first), nothing would end the wait.
  if (!live) throw new Refused("no deploy is known on this install yet (only an install that updates itself reports one, within minutes of starting), so nothing would end this wait: wait for the commit to land or the pull request to merge (no until), or check again later.");
  if (live.repo.toLowerCase() !== t.key) throw new Refused(`only ${live.repo} deploys on this install, so a deployed wait on ${t.full} would never end: ask about ${live.repo}, or wait for ${t.full} to close or land on its default branch (no until).`);
  let sha = t.sha;
  let ref = sha ?? `#${t.number}`;
  if (t.number !== undefined) {
    const pr = await gh.get<{ state: string; merged?: boolean; merge_commit_sha?: string | null }>(`/repos/${t.full}/pulls/${t.number}`);
    if (pr.state === "closed" && pr.merged !== true) return { armed: false, now: neverDeployed(t.full, t.number) };
    if (pr.merged === true && pr.merge_commit_sha) {
      sha = pr.merge_commit_sha.toLowerCase();
      ref = sha;
    }
  }
  const check = async (): Promise<string | undefined> => {
    const now = await liveDeploy(ctx);
    return sha && now && (await contains(gh, t.full, sha, now.product)) ? carries(now, sha) : undefined;
  };
  const before = await check();
  if (before) return { armed: false, now: before };
  // Not on the default branch yet (or, for a pull request, not merged): only then does the feed's answer matter, so a commit
  // already landed arms ready without the feed lookup.
  const onDefault = sha ? await contains(gh, t.full, sha, (await gh.get<{ default_branch: string }>(`/repos/${t.full}`)).default_branch) : false;
  const watched = onDefault ? false : await feedWatches(gh, ctx, t.full);
  const ready = onDefault || !watched;
  const unarm = () => ctx.db.query("delete from task_deploy_waits where task = $1 and repo = $2 and ref = $3", [task, t.key, ref]);
  const { fresh, after } = await armThenLook(
    async () => (await ctx.db.query("insert into task_deploy_waits (task, repo, ref, ready) values ($1, $2, $3, $4) on conflict (task, repo, ref) do nothing returning task", [task, t.key, ref, ready])).rowCount > 0,
    unarm,
    check,
  );
  if (after) return { armed: false, now: after };
  // A pull request that merged or closed between the read and the row: the feed's close found no row, so settle it here.
  if (fresh && !sha && t.number !== undefined) {
    const pr = await gh.get<{ state: string; merged?: boolean }>(`/repos/${t.full}/pulls/${t.number}`);
    if (pr.state === "closed" && pr.merged !== true) {
      await unarm();
      return { armed: false, now: neverDeployed(t.full, t.number) };
    }
    if (pr.merged === true) await ctx.db.query("update task_deploy_waits set ready = true where task = $1 and repo = $2 and ref = $3", [task, t.key, ref]);
  }
  const what = sha ? `${t.full}@${sha}` : `${t.full}#${t.number}`;
  return { armed: true, now: `${what} is not in the live deploy (release ${live.release}, product ${short(live.product)}): this task runs again when a deploy settles after it ${sha ? "is on the default branch" : "merges"}, to ask whether that deploy carries it. End your turn.` };
}

/** Whether the task holds any wait armed here: a close, a commit landing or a deploy. */
export async function armedFor(task: string, ctx: HostApi): Promise<boolean> {
  const { rowCount } = await ctx.db.query(
    "select 1 from task_waits where task = $1 union all select 1 from task_sha_waits where task = $1 union all select 1 from task_deploy_waits where task = $1 limit 1",
    [task],
  );
  return rowCount > 0;
}

const Effects = z.array(z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string(), wake: z.literal(true).optional() }));
type Effect = z.infer<typeof Effects>[number];
// Every comment this handler stores is a wait ending; a receipt stored before `wake` existed is one too.
const stored = (effects: unknown): Effect[] => Effects.parse(effects).map((e) => ({ ...e, wake: true }));
const Ev = z.object({
  position: z.string(),
  kind: z.string(),
  at: z.string().optional(),
  body: z
    .object({
      resource: z.string().optional(),
      data: z.object({ number: z.number().int().optional(), merged: z.boolean().optional(), change: z.string().optional(), state_reason: z.string().nullable().optional(), closed_at: z.string().optional(), after: z.string().optional(), commits: z.array(z.string()).optional() }).loose().optional(),
      position: z.string().optional(),
      ref: z.string().optional(),
      connection: z.string().optional(),
      tool: z.string().optional(),
      outcome: z.string().optional(),
    })
    .loose(),
});
const Deploy = z.object({
  position: z.string(),
  kind: z.literal("deploy.settled"),
  body: z.object({ release: z.string(), product: z.string(), repo: z.string() }).loose(),
});
const eventsOf = <T>(input: unknown, schema: z.ZodType<T>): T[] =>
  z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((v) => {
    const e = schema.safeParse(v);
    return e.success ? [e.data] : [];
  });

/** Deployed waits that just became ready (the feed delivered the push or merge after a deploy had settled): the deploy already live is the one to ask about, so they wake now rather than at the next release. */
async function wakeFlipped(q: Query, position: string, repo: string, flipped: Record<string, unknown>[]): Promise<Effect[]> {
  const live = (await q("select repo, release, product from live_deploy where repo = $1", [repo.toLowerCase()])).rows[0];
  if (!live || flipped.length === 0) return [];
  await q("delete from task_deploy_waits w where repo = $1 and exists (select 1 from unnest($2::text[], $3::text[]) f(task, ref) where f.task = w.task and f.ref = w.ref)", [repo.toLowerCase(), flipped.map((f) => String(f.task)), flipped.map((f) => String(f.ref))]);
  return flipped.map((f) => ({ position, kind: "comment", task: String(f.task), body: wakeText(String(live.release), String(live.product), repo, String(f.ref)), wake: true }));
}

/** The feed's closes (a PR closed or merged, an issue closed, the code host's own merge or close) end the waits armed before
 * them; a push of the default branch (the feed's, which lists its commits) ends the commit waits on any commit it brought. */
export function onWait(input: unknown, ctx: HostApi): Promise<Effect[]> {
  return deliverBatch(ctx, eventsOf(input, Ev), stored, async (e, { query: q }) => {
    // A merge among the feed's events is queued for the churn pass in the same transaction and receipt as the waits' own work.
    await queueMerges([e], q);
    if (e.kind === "call.outcome") {
      await onProblemOutcome(q, e.body);
      return [];
    }
    const resource = e.body.resource;
    if (resource === undefined) return [];
    const d = e.body.data;
    const closes = e.kind === "pull_request.closed" || e.kind === "issues.closed" || (e.kind === "codehost.pr_changed" && (d?.change === "merged" || d?.change === "closed"));
    const effects: Effect[] = [];
    if (closes && d?.number !== undefined) {
      const repo = resource.toLowerCase();
      const pr = e.kind !== "issues.closed";
      const merged = e.kind === "pull_request.closed" ? d.merged === true : d.change === "merged";
      // A close the feed delivers late, from before a wait was armed (the item reopened meanwhile), is not that wait's end.
      // GitHub's times are whole seconds, so a close in the second a wait was armed counts; with no close time, the event's logged time.
      const when = [d.closed_at, e.at].map((t) => (t && !Number.isNaN(Date.parse(t)) ? new Date(t) : null)).find((t) => t !== null) ?? null;
      const rows = (await q("delete from task_waits where repo = $1 and number = $2 and ($3::timestamptz is null or date_trunc('second', armed_at) <= $3) returning task", [repo, d.number, when])).rows;
      for (const r of rows) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: said(resource, d.number, { merged, reason: d.state_reason, pr }), wake: true });
      // A pull request waited on for its deploy: a merge makes the next settled deploy worth asking about (no comment: the deploy wakes it); a close without one ends it.
      if (pr && merged) {
        const flipped = (await q("update task_deploy_waits set ready = true where repo = $1 and ref = $2 and not ready and ($3::timestamptz is null or date_trunc('second', armed_at) <= $3) returning task, ref", [repo, `#${d.number}`, when])).rows;
        effects.push(...(await wakeFlipped(q, e.position, resource, flipped)));
      } else if (pr) {
        const gone = (await q("delete from task_deploy_waits where repo = $1 and ref = $2 and ($3::timestamptz is null or date_trunc('second', armed_at) <= $3) returning task", [repo, `#${d.number}`, when])).rows;
        for (const r of gone) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: `${said(resource, d.number, { merged, reason: d.state_reason, pr })} No deploy will carry it.`, wake: true });
      }
    }
    // Only the feed's push (the default branch's move, which lists the commits it brought) lands a commit there: an auto-deploying
    // app's branch scope says `push` too, with no commits.
    if (e.kind === "push" && d?.after && d.commits !== undefined) {
      // Any move that brought it ends the wait, whenever the feed logged it: a commit on the default branch stays there.
      const brought = [...new Set([...(d.commits ?? []), d.after].map((c) => c.toLowerCase()))];
      const rows = (await q("delete from task_sha_waits w where repo = $1 and exists (select 1 from unnest($2::text[]) c where c like w.sha || '%') returning task, sha", [resource.toLowerCase(), brought])).rows;
      for (const r of rows) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: landed(resource, String(r.sha)), wake: true });
      // A commit waited on for its deploy is now on the default branch: the next settled deploy is worth asking about.
      const flipped = (await q("update task_deploy_waits w set ready = true where repo = $1 and not ready and ref not like '#%' and exists (select 1 from unnest($2::text[]) c where c like w.ref || '%') returning task, ref", [resource.toLowerCase(), brought])).rows;
      effects.push(...(await wakeFlipped(q, e.position, resource, flipped)));
    }
    return effects;
  });
}

/** `deploy.settled`: the live deploy is remembered, and each ready deployed wait on that repository is woken once, naming the release. */
export function onDeploy(input: unknown, ctx: HostApi): Promise<Effect[]> {
  return deliverBatch(ctx, eventsOf(input, Deploy), stored, async (e, { query: q }) => {
    const { release, product, repo } = e.body;
    await q("insert into live_deploy (repo, release, product) values ($1, $2, $3) on conflict (repo) do update set release = excluded.release, product = excluded.product, at = now()", [repo.toLowerCase(), release, product.toLowerCase()]);
    const rows = (await q("delete from task_deploy_waits where repo = $1 and ready returning task, ref", [repo.toLowerCase()])).rows;
    return rows.map((r) => ({ position: e.position, kind: "comment" as const, task: String(r.task), body: wakeText(release, product, repo, String(r.ref)), wake: true as const }));
  });
}

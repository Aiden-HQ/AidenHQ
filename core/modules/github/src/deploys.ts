import { z, type HostApi } from "@aidenhq/core-sdk";
import { Refused, type GitHub } from "./client.ts";
import { feedWatches } from "./source-op.ts";
import type { Ctx } from "./tool.ts";

// `github_wait` with `until: "deployed"`: the task waits for the live deploy to carry a commit, or a pull request's merge. The
// kernel's `deploy.settled` event (a release running and healthy, with its product commit) is the only word of a deploy; a
// subscriber has no credentialed read, so the check that a product carries a commit happens here, at arming. A wait whose commit
// is on the default branch (or whose pull request merged) is `ready`, and each settled deploy wakes it once with the release:
// the agent asks again, and the answer is then exact (carried, or armed for the next deploy).

type Live = { repo: string; release: string; product: string };
const short = (sha: string) => sha.slice(0, 7);
const carries = (l: Live, sha: string) => `${sha} is live: release ${l.release} (product ${short(l.product)}) carries it.`;

/** Whether `sha` is in `tip`'s history (GitHub's compare: the tip is ahead of it, or is it). */
export async function contains(gh: GitHub, repo: string, sha: string, tip: string): Promise<boolean> {
  const c = await gh.get<{ status: string }>(`/repos/${repo}/compare/${sha}...${tip}`);
  return c.status === "ahead" || c.status === "identical";
}

const liveDeploy = async (ctx: HostApi): Promise<Live | undefined> => {
  const r = (await ctx.db.query("select repo, release, product from live_deploy order by at desc limit 1", [])).rows[0];
  return r ? { repo: String(r.repo), release: String(r.release), product: String(r.product) } : undefined;
};

type Target = { full: string; key: string; sha?: string; number?: number; said?: string };

/** Arms (or answers) a deployed wait; `target` is a commit, or a pull request (`number`). */
export async function armDeployed(t: Target, { gh, ctx }: Ctx, task: string): Promise<{ armed: boolean; now: string }> {
  const live = await liveDeploy(ctx);
  // Only a settled deploy names the repository that deploys here; with none yet (an install that does not update itself, or
  // one that has not reported its first), nothing would end the wait.
  if (!live) throw new Refused("no deploy is known on this install yet (only an install that updates itself reports one, within minutes of starting), so nothing would end this wait: wait for the commit to land or the pull request to merge (no until), or check again later.");
  if (live.repo.toLowerCase() !== t.key) throw new Refused(`only ${live.repo} deploys on this install, so a deployed wait on ${t.full} would never end: ask about ${live.repo}, or wait for ${t.full} to close or land on its default branch (no until).`);
  let sha = t.sha;
  let ref = sha ?? `#${t.number}`;
  if (t.number !== undefined) {
    const pr = await gh.get<{ state: string; merged?: boolean; merge_commit_sha?: string | null }>(`/repos/${t.full}/pulls/${t.number}`);
    if (pr.state === "closed" && pr.merged !== true) return { armed: false, now: `GitHub: ${t.full}#${t.number} closed without merging, so no deploy will carry it.` };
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
  const landed = sha ? (await contains(gh, t.full, sha, (await gh.get<{ default_branch: string }>(`/repos/${t.full}`)).default_branch)) : false;
  const watched = landed ? false : await feedWatches(gh, ctx, t.full);
  const ready = landed || !watched;
  const fresh = (await ctx.db.query("insert into task_deploy_waits (task, repo, ref, ready) values ($1, $2, $3, $4) on conflict (task, repo, ref) do nothing returning task", [task, t.key, ref, ready])).rowCount > 0;
  // A deploy that settled between the read and the row would find no wait: look again now that it is armed.
  const after = await check().catch(async (err: unknown) => {
    if (fresh) await ctx.db.query("delete from task_deploy_waits where task = $1 and repo = $2 and ref = $3", [task, t.key, ref]);
    throw err;
  });
  if (after) {
    if (fresh) await ctx.db.query("delete from task_deploy_waits where task = $1 and repo = $2 and ref = $3", [task, t.key, ref]);
    return { armed: false, now: after };
  }
  // A pull request that merged or closed between the read and the row: the feed's close found no row, so settle it here.
  if (fresh && !sha && t.number !== undefined) {
    const pr = await gh.get<{ state: string; merged?: boolean }>(`/repos/${t.full}/pulls/${t.number}`);
    if (pr.state === "closed" && pr.merged !== true) {
      await ctx.db.query("delete from task_deploy_waits where task = $1 and repo = $2 and ref = $3", [task, t.key, ref]);
      return { armed: false, now: `GitHub: ${t.full}#${t.number} closed without merging, so no deploy will carry it.` };
    }
    if (pr.merged === true) await ctx.db.query("update task_deploy_waits set ready = true where task = $1 and repo = $2 and ref = $3", [task, t.key, ref]);
  }
  const what = sha ? `${t.full}@${sha}` : `${t.full}#${t.number}`;
  return { armed: true, now: `${what} is not in the live deploy (release ${live.release}, product ${short(live.product)}): this task runs again when a deploy settles after it ${sha ? "is on the default branch" : "merges"}, to ask whether that deploy carries it. End your turn.` };
}

type Query = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
const wakeText = (release: string, product: string, repo: string, ref: string) => `GitHub: release ${release} (product ${short(product)}) is live on ${repo}. Ask github_wait again for ${ref} with until "deployed" to learn whether it carries it.`;

/** Waits that just became ready (the feed delivered the push or merge after a deploy had settled): the deploy already live is the one to ask about, so they wake now rather than at the next release. */
export async function wakeFlipped(q: Query, position: string, repo: string, flipped: { task: string; ref: string }[]): Promise<{ position: string; kind: "comment"; task: string; body: string }[]> {
  const live = (await q("select repo, release, product from live_deploy where repo = $1", [repo.toLowerCase()])).rows[0];
  if (!live || flipped.length === 0) return [];
  await q("delete from task_deploy_waits w where repo = $1 and exists (select 1 from unnest($2::text[], $3::text[]) f(task, ref) where f.task = w.task and f.ref = w.ref)", [repo.toLowerCase(), flipped.map((f) => f.task), flipped.map((f) => f.ref)]);
  return flipped.map((f) => ({ position, kind: "comment", task: f.task, body: wakeText(String(live.release), String(live.product), repo, f.ref) }));
}

const Effects = z.array(z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string() }));
type Effect = z.infer<typeof Effects>[number];
const Deploy = z.object({
  position: z.string(),
  kind: z.literal("deploy.settled"),
  body: z.object({ release: z.string(), product: z.string(), repo: z.string() }).loose(),
});

/** `deploy.settled`: the live deploy is remembered, and each ready deployed wait on that repository is woken once, naming the release. */
export async function onDeploy(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((v) => {
    const e = Deploy.safeParse(v);
    return e.success ? [e.data] : [];
  });
  return ctx.db.tx(async ({ query: q }) => {
    const out: Effect[] = [];
    for (const e of events) {
      const prior = (await q("select effects from wait_deliveries where position = $1", [e.position])).rows[0];
      if (prior) {
        out.push(...Effects.parse(prior.effects));
        continue;
      }
      const { release, product, repo } = e.body;
      await q("insert into live_deploy (repo, release, product) values ($1, $2, $3) on conflict (repo) do update set release = excluded.release, product = excluded.product, at = now()", [repo.toLowerCase(), release, product.toLowerCase()]);
      const rows = (await q("delete from task_deploy_waits where repo = $1 and ready returning task, ref", [repo.toLowerCase()])).rows;
      const effects: Effect[] = rows.map((r) => ({ position: e.position, kind: "comment", task: String(r.task), body: wakeText(release, product, repo, String(r.ref)) }));
      await q("insert into wait_deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(effects)]);
      out.push(...effects);
    }
    return out;
  });
}

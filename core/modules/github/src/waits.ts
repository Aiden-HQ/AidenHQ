import { z, type HostApi } from "@aidenhq/core-sdk";
import { parseRef, ref, Refused, splitRepo } from "./client.ts";
import { armDeployed, contains, wakeFlipped } from "./deploys.ts";
import { configOf } from "./source-op.ts";
import { read, type Read } from "./tool.ts";

// `github_wait`: the task waits for a pull request or issue to close (a merge is a close), for a commit to reach the
// default branch, or (`until: "deployed"`, deploys.ts) for the live deploy to carry a commit or a merged pull request. The feed event that ends it (a close, or the default branch's move that brought the commit) comes to
// `onWait`, which comments on the task with what happened: that comment wakes its agent, as any comment does. A wait on
// something already done answers at once and arms nothing; one on a repo the change feed does not watch is refused, since
// nothing would report it.

type Item = { state: string; state_reason?: string | null; pull_request?: unknown };
type Seen = { merged: boolean; reason?: string | null | undefined; pr: boolean };
const landed = (repo: string, sha: string) => `GitHub: ${sha} is on ${repo}'s default branch.`;
const said = (repo: string, n: number, s: Seen) => `GitHub: ${repo}#${n} ${s.pr ? (s.merged ? "merged" : "closed without merging") : `closed (${s.reason || "closed"})`}.`;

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
      const watched = (await configOf(ctx).repos()).some((x) => x.toLowerCase() === key);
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
      // Arming again changes nothing: a wait the task already held stays, whatever the look after finds.
      const arm = sha
        ? ctx.db.query("insert into task_sha_waits (task, repo, sha) values ($1, $2, $3) on conflict (task, repo, sha) do nothing returning task", [task, key, sha])
        : ctx.db.query("insert into task_waits (task, repo, number) values ($1, $2, $3) on conflict (task, repo, number) do nothing returning task", [task, key, r.number]);
      const fresh = (await arm).rowCount > 0;
      // A close or push that came between the read and the row would find no wait: look again now that it is armed.
      const unarm = async () => {
        if (!fresh) return;
        if (sha) await ctx.db.query("delete from task_sha_waits where task = $1 and repo = $2 and sha = $3", [task, key, sha]);
        else await ctx.db.query("delete from task_waits where task = $1 and repo = $2 and number = $3", [task, key, r.number]);
      };
      // A failed look leaves nothing armed: the call fails whole.
      const after = await look().catch(async (err: unknown) => {
        await unarm();
        throw err;
      });
      if (after) {
        await unarm();
        return { armed: false, now: after };
      }
      return { armed: true, now: `${what} ${sha ? "is not on the default branch yet" : "is open"}: this task runs again when it ${sha ? "lands there" : "closes or merges"}. End your turn.` };
    },
  ),
};

/** Whether the task holds any wait armed here: a close, a commit landing or a deploy. */
export async function armedFor(task: string, ctx: HostApi): Promise<boolean> {
  const { rowCount } = await ctx.db.query(
    "select 1 from task_waits where task = $1 union all select 1 from task_sha_waits where task = $1 union all select 1 from task_deploy_waits where task = $1 limit 1",
    [task],
  );
  return rowCount > 0;
}

const Effects = z.array(z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string() }));
type Effect = z.infer<typeof Effects>[number];
const Ev = z.object({
  position: z.string(),
  kind: z.string(),
  at: z.string().optional(),
  body: z.object({ resource: z.string(), data: z.object({ number: z.number().int().optional(), merged: z.boolean().optional(), change: z.string().optional(), state_reason: z.string().nullable().optional(), closed_at: z.string().optional(), after: z.string().optional(), commits: z.array(z.string()).optional() }).loose().optional() }).loose(),
});

/** The feed's closes (a PR closed or merged, an issue closed, the code host's own merge or close) end the waits armed before
 * them; a push (the default branch's move, the only branch the feed follows) ends the commit waits on any commit it brought. */
export async function onWait(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events = z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((v) => {
    const e = Ev.safeParse(v);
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
      const d = e.body.data;
      const closes = e.kind === "pull_request.closed" || e.kind === "issues.closed" || (e.kind === "codehost.pr_changed" && (d?.change === "merged" || d?.change === "closed"));
      const effects: Effect[] = [];
      if (closes && d?.number !== undefined) {
        const repo = e.body.resource.toLowerCase();
        const pr = e.kind !== "issues.closed";
        const merged = e.kind === "pull_request.closed" ? d.merged === true : d.change === "merged";
        // A close the feed delivers late, from before a wait was armed (the item reopened meanwhile), is not that wait's end.
        // GitHub's times are whole seconds, so a close in the second a wait was armed counts; with no close time, the event's logged time.
        const when = [d.closed_at, e.at].map((t) => (t && !Number.isNaN(Date.parse(t)) ? new Date(t) : null)).find((t) => t !== null) ?? null;
        const rows = (await q("delete from task_waits where repo = $1 and number = $2 and ($3::timestamptz is null or date_trunc('second', armed_at) <= $3) returning task", [repo, d.number, when])).rows;
        for (const r of rows) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: said(e.body.resource, d.number, { merged, reason: d.state_reason, pr }) });
        // A pull request waited on for its deploy: a merge makes the next settled deploy worth asking about (no comment: the deploy wakes it); a close without one ends it.
        if (pr && merged) {
          const flipped = (await q("update task_deploy_waits set ready = true where repo = $1 and ref = $2 and not ready and ($3::timestamptz is null or date_trunc('second', armed_at) <= $3) returning task, ref", [repo, `#${d.number}`, when])).rows;
          effects.push(...(await wakeFlipped(q, e.position, e.body.resource, flipped.map((f) => ({ task: String(f.task), ref: String(f.ref) })))));
        }
        else if (pr) {
          const gone = (await q("delete from task_deploy_waits where repo = $1 and ref = $2 and ($3::timestamptz is null or date_trunc('second', armed_at) <= $3) returning task", [repo, `#${d.number}`, when])).rows;
          for (const r of gone) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: `${said(e.body.resource, d.number, { merged, reason: d.state_reason, pr })} No deploy will carry it.` });
        }
      }
      if (e.kind === "push" && d?.after) {
        // Any move that brought it ends the wait, whenever the feed logged it: a commit on the default branch stays there.
        const brought = [...new Set([...(d.commits ?? []), d.after].map((c) => c.toLowerCase()))];
        const rows = (await q("delete from task_sha_waits w where repo = $1 and exists (select 1 from unnest($2::text[]) c where c like w.sha || '%') returning task, sha", [e.body.resource.toLowerCase(), brought])).rows;
        for (const r of rows) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: landed(e.body.resource, String(r.sha)) });
        // A commit waited on for its deploy is now on the default branch: the next settled deploy is worth asking about.
        const flipped = (await q("update task_deploy_waits w set ready = true where repo = $1 and not ready and ref not like '#%' and exists (select 1 from unnest($2::text[]) c where c like w.ref || '%') returning task, ref", [e.body.resource.toLowerCase(), brought])).rows;
        effects.push(...(await wakeFlipped(q, e.position, e.body.resource, flipped.map((f) => ({ task: String(f.task), ref: String(f.ref) })))));
      }
      await q("insert into wait_deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(effects)]);
      out.push(...effects);
    }
    return out;
  });
}

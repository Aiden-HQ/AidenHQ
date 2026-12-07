import { z, type HostApi } from "@aidenhq/core-sdk";
import { parseRef, ref, Refused } from "./client.ts";
import { configOf } from "./source-op.ts";
import { read, type Read } from "./tool.ts";

// `github_wait`: the task waits for a pull request or issue to close (a merge is a close). The feed event that ends it comes
// to `onWait`, which comments on the task with what happened: that comment wakes its agent, as any comment does. A wait on
// something already closed answers at once and arms nothing; one on a repo the change feed does not watch is refused, since
// nothing would report its close.

type Item = { state: string; state_reason?: string | null; pull_request?: unknown };
type Seen = { merged: boolean; reason?: string | null | undefined; pr: boolean };
const said = (repo: string, n: number, s: Seen) => `GitHub: ${repo}#${n} ${s.pr ? (s.merged ? "merged" : "closed without merging") : `closed (${s.reason || "closed"})`}.`;

export const waitReads: Record<string, Read> = {
  github_wait: read(
    "Wait for a pull request or issue to close or merge: you run again on this task when it does, with a comment saying which. Give its URL, or owner/repo#number. If it has already closed, the answer says so now and nothing is armed. For a repo the change feed does not watch it says so; read the item again on a reminder (remind_at) there. After arming, end your turn.",
    z.object(ref),
    async (a, { gh, ctx }) => {
      const task = ctx.call.ref?.task;
      if (!task) throw new Error("github_wait waits a task: call it from a task's run");
      const r = parseRef(a);
      const full = `${r.owner}/${r.repo}`;
      const watched = (await configOf(ctx).repos()).some((x) => x.toLowerCase() === full.toLowerCase());
      if (!watched) throw new Refused(`the change feed does not watch ${full}, so nothing would wake this task when it closes: read ${full}#${r.number} again at a time you pick (remind_at), or add the repo to the GitHub connection's repos.`);
      const look = async (): Promise<Seen | undefined> => {
        const item = await gh.get<Item>(`/repos/${full}/issues/${r.number}`);
        if (item.state !== "closed") return undefined;
        const pr = item.pull_request ? await gh.get<{ merged?: boolean }>(`/repos/${full}/pulls/${r.number}`) : undefined;
        return { merged: pr?.merged === true, reason: item.state_reason, pr: Boolean(item.pull_request) };
      };
      const before = await look();
      if (before) return { armed: false, now: said(full, r.number, before) };
      // Arming again changes nothing: a wait the task already held stays, whatever the look after finds.
      const fresh = (await ctx.db.query("insert into task_waits (task, repo, number) values ($1, $2, $3) on conflict (task, repo, number) do nothing returning task", [task, full.toLowerCase(), r.number])).rowCount > 0;
      // A close that came between the read and the row would find no wait: look again now that it is armed.
      const unarm = async () => {
        if (fresh) await ctx.db.query("delete from task_waits where task = $1 and repo = $2 and number = $3", [task, full.toLowerCase(), r.number]);
      };
      // A failed look leaves nothing armed: the call fails whole.
      const after = await look().catch(async (err: unknown) => {
        await unarm();
        throw err;
      });
      if (after) {
        await unarm();
        return { armed: false, now: said(full, r.number, after) };
      }
      return { armed: true, now: `${full}#${r.number} is open: this task runs again when it closes or merges. End your turn.` };
    },
  ),
};

const Effects = z.array(z.object({ position: z.string(), kind: z.literal("comment"), task: z.string(), body: z.string() }));
type Effect = z.infer<typeof Effects>[number];
const Ev = z.object({
  position: z.string(),
  kind: z.string(),
  at: z.string().optional(),
  body: z.object({ resource: z.string(), data: z.object({ number: z.number().int().optional(), merged: z.boolean().optional(), change: z.string().optional(), state_reason: z.string().nullable().optional(), closed_at: z.string().optional() }).loose().optional() }).loose(),
});

/** The feed's closes (a PR closed or merged, an issue closed, the code host's own merge or close) end the waits armed before them. */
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
      }
      await q("insert into wait_deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(effects)]);
      out.push(...effects);
    }
    return out;
  });
}

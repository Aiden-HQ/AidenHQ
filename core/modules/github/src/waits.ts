import { z, type HostApi } from "@aidenhq/core-sdk";
import { parseRef, ref } from "./client.ts";
import { read, type Read } from "./tool.ts";

// `github_wait`: the task waits for a pull request or issue to close (a merge is a close). The feed event that ends it comes
// to `onWait`, which comments on the task with what happened: that comment wakes its agent, as any comment does. A wait on
// something already closed answers at once and arms nothing.

type Item = { state: string; state_reason?: string | null; pull_request?: unknown };
const said = (repo: string, n: number, merged: boolean, reason?: string | null) => `GitHub: ${repo}#${n} ${merged ? "merged" : reason === "completed" ? "closed (completed)" : "closed without merging"}.`;

export const waitReads: Record<string, Read> = {
  github_wait: read(
    "Wait for a pull request or issue to close or merge: you run again on this task when it does, with a comment saying which. Give its URL, or owner/repo#number. If it has already closed, the answer says so now and nothing is armed. After arming, end your turn.",
    z.object(ref),
    async (a, { gh, ctx }) => {
      const task = ctx.call.ref?.task;
      if (!task) throw new Error("github_wait waits a task: call it from a task's run");
      const r = parseRef(a);
      const full = `${r.owner}/${r.repo}`;
      const item = await gh.get<Item>(`/repos/${full}/issues/${r.number}`);
      if (item.state === "closed") {
        const pr = item.pull_request ? await gh.get<{ merged?: boolean }>(`/repos/${full}/pulls/${r.number}`) : undefined;
        return { armed: false, now: said(full, r.number, pr?.merged === true, item.state_reason) };
      }
      await ctx.db.query("insert into task_waits (task, repo, number) values ($1, $2, $3) on conflict (task, repo, number) do update set armed_at = now()", [task, full.toLowerCase(), r.number]);
      return { armed: true, now: `${full}#${r.number} is open: this task runs again when it closes or merges. End your turn.` };
    },
  ),
};

const Ev = z.object({
  position: z.string(),
  kind: z.string(),
  body: z.object({ resource: z.string(), data: z.object({ number: z.number().int().optional(), merged: z.boolean().optional(), change: z.string().optional(), state_reason: z.string().nullable().optional() }).loose().optional() }).loose(),
});
type Effect = { position: string; kind: "comment"; task: string; body: string };

/** The feed's closes (a PR closed or merged, an issue closed, the code host's own merge or close) end the waits on that item. */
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
        out.push(...(prior.effects as Effect[]));
        continue;
      }
      const d = e.body.data;
      const closes = e.kind === "pull_request.closed" || e.kind === "issues.closed" || (e.kind === "codehost.pr_changed" && (d?.change === "merged" || d?.change === "closed"));
      const effects: Effect[] = [];
      if (closes && d?.number !== undefined) {
        const repo = e.body.resource.toLowerCase();
        const merged = e.kind === "pull_request.closed" ? d.merged === true : d.change === "merged";
        const rows = (await q("delete from task_waits where repo = $1 and number = $2 returning task", [repo, d.number])).rows;
        for (const r of rows) effects.push({ position: e.position, kind: "comment", task: String(r.task), body: said(e.body.resource, d.number, merged, d.state_reason) });
      }
      await q("insert into wait_deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(effects)]);
      out.push(...effects);
    }
    return out;
  });
}

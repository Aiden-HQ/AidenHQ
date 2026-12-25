// The one-time move from the fix, parked and triage tasks agents kept by hand to the fix tasks filed in code (src/fixes.ts).
// Runs while the `switchover` row stands (migration 0018) and drops it once a pass finds every old task settled, so a lost effect is asked again.
import { text, type Effect, type HostApi } from "@aidenhq/core-sdk";
import { z } from "zod";

const KEY = "security:switchover";
const Found = z.array(z.looseObject({ task: z.string(), number: z.number(), status: z.string(), assignee: z.string().nullable(), filings: z.array(z.looseObject({ key: z.string(), filer: z.string() })) }));
type Old = z.infer<typeof Found>[number];

/** The open tasks carrying any of these markers, stored plain or as an agent's own (`source:`). */
async function openWith(ctx: HostApi, markers: string[]): Promise<Old[]> {
  const all = [...new Set(markers)].flatMap((m) => [m, `source:${m}`]).filter((m) => m.length <= 500);
  const out = new Map<string, Old>();
  for (let i = 0; i < all.length; i += 100) {
    let after: string | undefined;
    do {
      const page = await ctx.host("tasks.find", { markers: all.slice(i, i + 100), ...(after ? { after } : {}) });
      for (const t of Found.parse(page.tasks)) if (t.status === "open" || t.status === "waiting_owner") out.set(t.task, t);
      after = page.next;
    } while (after);
  }
  return [...out.values()];
}
const carried = async (ctx: HostApi): Promise<string[]> =>
  (await ctx.db.query("select f.target from follow_ups f join switchover s on f.rev <= s.upto where f.whose = 'fleet'")).rows.map((r) => text(r.target));
// A target as its old task marked it: a parked one wrote `@` as `/`.
const marked = (kind: string, target: string): string[] => [`security:${kind}:${target}`, `security:${kind}:${target.replaceAll("@", "/")}`];

const pending = async (ctx: HostApi): Promise<boolean> => (await ctx.db.query("select 1 from switchover")).rows.length > 0;

/** Before the fix tasks are filed: a target whose open task is the owner's stays on that task. */
export async function keepOwners(ctx: HostApi): Promise<void> {
  if (!(await pending(ctx))) return;
  for (const target of await carried(ctx)) {
    const mine = (await openWith(ctx, marked("private", target))).length > 0 || (await openWith(ctx, [...marked("target", target), ...marked("parked", target)])).some((t) => t.assignee === "owner");
    if (mine) await ctx.db.query("update findings set fix = null, fix_change = null where target = $1 and fix = 'fleet'", [target]);
  }
}

/** Once every carried target has its fix task: the old triage tasks close here, and one task has Security Watch close those an agent filed, which no module may. */
export async function closeOld(ctx: HostApi, position: string): Promise<Effect[]> {
  const q = ctx.db.query;
  if (!(await pending(ctx)) || (await carried(ctx)).length) return [];
  const targets = (await q("select target from findings union select target from scans")).rows.map((r) => text(r.target));
  const hidden = new Set((await openWith(ctx, targets.flatMap((t) => marked("private", t)))).map((t) => t.task));
  const closable = (t: Old): boolean => t.assignee !== "owner" && !hidden.has(t.task);
  const triage = (await openWith(ctx, (await q("select finding_id from findings")).rows.map((r) => `finding:${text(r.finding_id)}`))).filter(closable);
  const keys = [...new Set(triage.flatMap((t) => t.filings.filter((f) => f.filer === "security" && f.key.startsWith("finding-group:")).map((f) => f.key)))];
  const byAgents = (await openWith(ctx, targets.flatMap((t) => [...marked("target", t), ...marked("parked", t)]))).filter(closable);
  const asked = !byAgents.length || (await ctx.host("tasks.find", { keys: [KEY] })).tasks.length > 0;
  if (!keys.length && asked) {
    await q("delete from switchover");
    return [];
  }
  return [
    ...keys.slice(0, 200).map((key): Effect => ({ position, kind: "close_keyed", key, as: "cancelled", body: "Replaced: findings are now judged from the scan's own queue, and each target has one fix task." })),
    ...(asked ? [] : [{
      position,
      kind: "create_task" as const,
      agent: "security-watch",
      title: "Close the old security fix tasks",
      body: [
        "Each target with confirmed findings now has one \"Security fix: <target>\" task, which the scan closes. These older tasks are replaced by them:",
        byAgents.map((t) => `T-${t.number}`).join(", "),
        "Where an old task has a pull request or other work under way, first comment it on the target's new task. Then close each as cancelled with one line naming the task that replaced it, or, where its target has none, saying that no confirmed finding is left there. Done when all of them are closed.",
      ].join("\n\n"),
      key: KEY,
      dedupe_closed: true as const,
      labels: ["security"],
    }]),
  ];
}

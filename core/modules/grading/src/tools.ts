import type { HostApi } from "@aidenhq/core-sdk";
import { isMap } from "@aidenhq/core-sdk";

const task = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error("task is the task's number");
  return v;
};

/** The task drawer's line for one task: null while it has no grade. */
export async function gradingLine(input: unknown, ctx: HostApi): Promise<{ text: string; tone: "ok" | "bad"; verdict: string; reason: string; at: string } | null> {
  const n = task(isMap(input) ? input.task : undefined);
  const r = (await ctx.db.query("select verdict, reason, at from grades where task = $1", [n])).rows[0];
  if (!r) return null;
  const met = r.verdict === "met";
  return { text: `${met ? "Met" : "Not met"}: ${String(r.reason)}`, tone: met ? "ok" : "bad", verdict: String(r.verdict), reason: String(r.reason), at: new Date(String(r.at)).toISOString() };
}

/** Puts a task's grade unless it has one: the first grade wins. */
async function record(ctx: HostApi, task: number, verdict: string, reason: string, agent: string): Promise<boolean> {
  const r = await ctx.db.query("insert into grades (task, verdict, reason, agent) values ($1, $2, $3, $4) on conflict (task) do nothing", [task, verdict, reason, agent]);
  return r.rowCount > 0;
}

/** One grade per task: the first call wins, so a replayed run (effect key `grade:<task>`) records nothing new. */
export async function gradingRecord(input: unknown, ctx: HostApi): Promise<{ task: number; recorded: boolean }> {
  const a = isMap(input) ? input : {};
  const n = task(a.task);
  if (a.verdict !== "met" && a.verdict !== "unmet") throw new Error("verdict is met or unmet");
  if (typeof a.reason !== "string" || !a.reason.trim() || a.reason.length > 500) throw new Error("reason is one sentence of at most 500 characters");
  return { task: n, recorded: await record(ctx, n, a.verdict, a.reason.trim(), ctx.call.ref?.agent ?? "unknown") };
}

/**
 * The facts' own verdict, before any model reads a report (`subscribes.core`): a closed task whose agent's last run on it did
 * not finish is `unmet`, with why. Its selector names only such ends; a replayed batch records nothing new.
 */
export async function onUnfinished(input: unknown, ctx: HostApi): Promise<[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events : [];
  for (const e of events) {
    const body = isMap(e) && isMap(e.body) ? e.body : {};
    const facts = isMap(body.data) ? body.data : {};
    if (typeof body.number !== "number" || facts.last_run !== "failed") continue;
    const why = typeof facts.last_why === "string" && facts.last_why.trim() ? facts.last_why.trim() : "no reason recorded";
    const reason = `The agent's last run on it did not finish: ${why}`.slice(0, 500);
    await record(ctx, body.number, "unmet", reason, "core");
  }
  return [];
}

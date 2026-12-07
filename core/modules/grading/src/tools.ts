import type { HostApi } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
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

/** One grade per task: the first call wins, so a replayed run (effect key `grade:<task>`) records nothing new. */
export async function gradingRecord(input: unknown, ctx: HostApi): Promise<{ task: number; recorded: boolean }> {
  const a = isMap(input) ? input : {};
  const n = task(a.task);
  if (a.verdict !== "met" && a.verdict !== "unmet") throw new Error("verdict is met or unmet");
  if (typeof a.reason !== "string" || !a.reason.trim() || a.reason.length > 500) throw new Error("reason is one sentence of at most 500 characters");
  const r = await ctx.db.query("insert into grades (task, verdict, reason, agent) values ($1, $2, $3, $4) on conflict (task) do nothing", [n, a.verdict, a.reason.trim(), ctx.call.ref?.agent ?? "unknown"]);
  return { task: n, recorded: r.rowCount > 0 };
}

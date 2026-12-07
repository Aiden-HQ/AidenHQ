// A session's startup, from timestamps that already exist: the caller's clock at the call, the sandbox row's queued_at, the
// mtime of the session.json the launcher writes just before `docker run`, the runner's progress marks (MARK) and the first
// model call's spend row. Generic over arms: it reads only the sandbox row and its first generation's out folder.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MARK } from "../../image/runner/harness.ts";

export const PARTS = ["admit", "pickup", "container", "repo", "prep", "boot", "precall"] as const;
export type Part = (typeof PARTS)[number];
// Milliseconds. `toModelMs` is the sum of the parts; `toToolMs` and `toDoneMs` run from the same start to the first tool call
// and to the session's end (its row's ended_at). A part whose boundary is missing is null, and so is a total that needs it.
export type Startup = { toModelMs: number | null; toToolMs: number | null; toDoneMs: number | null; parts: Record<Part, number | null> };

type Q = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

/** First-generation progress marks: the first time each line was written. */
export function marks(progressFile: string): Map<string, number> {
  const seen = new Map<string, number>();
  let text = "";
  try {
    text = readFileSync(progressFile, "utf8");
  } catch {
    return seen;
  }
  for (const l of text.split("\n")) {
    if (!l) continue;
    try {
      const { at, line } = JSON.parse(l) as { at: string; line: string };
      if (!seen.has(line)) seen.set(line, Date.parse(at));
    } catch {
      // ignore: a torn last line
    }
  }
  return seen;
}

/** The startup of sandbox `id`, or null when it was relaunched (its queue time and folder are no longer the first start's). */
export async function startup(q: Q, o: { state: string; id: string; callAt?: number }): Promise<Startup | null> {
  const [row] = await q(
    `select s.queued_at, s.ended_at, s.relaunches, (select min(c.at) from core.spend c where c.workspace_id = s.workspace_id and c.parent_id = s.envelope) as first_call
       from core.sandboxes s where s.id = $1`,
    [o.id],
  );
  if (!row || Number(row["relaunches"]) > 0) return null;
  const out = join(o.state, "runs", o.id, "out", "g1");
  const time = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : undefined);
  let put: number | undefined;
  try {
    put = statSync(join(out, "session.json")).mtimeMs;
  } catch {
    put = undefined;
  }
  const m = marks(join(out, "progress.jsonl"));
  const queued = time(row["queued_at"]);
  const start = o.callAt ?? queued;
  const at = [o.callAt, queued, put, m.get(MARK.runner), m.get(MARK.synced), m.get(MARK.spawned), m.get(MARK.ready), time(row["first_call"])];
  const span = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? null : b - a);
  const parts = Object.fromEntries(PARTS.map((p, i) => [p, span(at[i], at[i + 1])])) as Record<Part, number | null>;
  return { parts, toModelMs: span(start, at[7]), toToolMs: span(start, m.get(MARK.tool)), toDoneMs: span(start, time(row["ended_at"])) };
}

const nearestRank = (xs: readonly number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? 0) : null;
};
const secs = (v: number | null) => (v === null ? null : Math.round(v / 100) / 10);

/** Per arm, for each part and both totals: the median and p90 in seconds over the items that have it, and how many do. */
export type Stat = { n: number; median_s: number | null; p90_s: number | null };
export const stat = (xs: readonly number[]): Stat => ({ n: xs.length, median_s: secs(nearestRank(xs, 0.5)), p90_s: secs(nearestRank(xs, 0.9)) });
export function startupReport(records: readonly { arm: string; startup: Startup | null }[]): Record<string, Record<"to_model" | "to_tool" | "to_done" | Part, Stat>> {
  const arms = [...new Set(records.map((r) => r.arm))].sort();
  return Object.fromEntries(
    arms.map((arm) => {
      const s = records.filter((r) => r.arm === arm).flatMap((r) => (r.startup ? [r.startup] : []));
      const row = (pick: (x: Startup) => number | null) => stat(s.map(pick).filter((v): v is number => v !== null));
      return [arm, { to_model: row((x) => x.toModelMs), to_tool: row((x) => x.toToolMs), to_done: row((x) => x.toDoneMs), ...(Object.fromEntries(PARTS.map((p) => [p, row((x) => x.parts[p])])) as Record<Part, Stat>) }];
    }),
  );
}

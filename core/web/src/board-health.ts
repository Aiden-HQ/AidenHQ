// Product telemetry's Board health (core/src/lifecycle/telemetry-board.ts): how long a short, fixed catalogue of actions takes and
// how each ended, and how the live stream fares while the page is visible. Counted in memory as latency buckets and outcome counts,
// and posted to this server's kernel at most once a minute; the kernel keeps them only while telemetry is on. Never a page, a URL,
// an id or any text: an action is named only by the literal table below.
import type { BoardActionName } from "../../src/board/contract";
import type { RouteKey } from "./kernel";

/** The routes timed, each as its catalogued action; every other route is not timed at all. */
const ACTIONS: Partial<Record<RouteKey, BoardActionName>> = {
  "GET /api/home": "home.load",
  "GET /api/tasks/:id": "task.load",
  "GET /api/search": "search",
  "POST /api/tasks": "task.create",
  "POST /api/tasks/:id/comments": "task.comment",
  "POST /api/tasks/:id/close": "task.close",
  "POST /api/agents/:key/chat": "chat.send",
  "POST /api/decisions/:id/decide": "approval.decide",
  "POST /api/connections/:id/connect": "connection.connect",
  "POST /api/settings": "setting.save",
};
/** Bucket upper bounds in ms, as the contract's LATENCY_MS (kinds/telemetry.ts); the last bucket is everything slower. */
const LATENCY_MS = [100, 250, 500, 1000, 2500, 5000, 10_000];
type Outcome = "ok" | "refused" | "failed" | "no_answer";
type Counts = { outcomes: Partial<Record<Outcome, number>>; ms: number[] };

const FLUSH_MS = 60_000;
const SAMPLE_MS = 10_000;
let actions = new Map<BoardActionName, Counts>();
let live = { visible_s: 0, polling_s: 0, resets: 0, drops: 0 };
/** When the first of these counts was taken: the kernel drops counts begun before telemetry was last turned on. */
let began = performance.now();
const isEmpty = () => actions.size === 0 && live.visible_s === 0 && live.resets === 0 && live.drops === 0;
/** A first count into an empty buffer starts its age. */
function starting(): void {
  if (isEmpty()) began = performance.now();
}

/** The catalogued action a route is, if it is one. */
export const actionOf = (key: RouteKey): BoardActionName | undefined => ACTIONS[key];

export function bucketOf(ms: number): number {
  const i = LATENCY_MS.findIndex((b) => ms <= b);
  return i < 0 ? LATENCY_MS.length : i;
}

/** One action finished: its outcome and how long it took. */
export function recordAction(action: BoardActionName, outcome: Outcome, ms: number): void {
  starting();
  const c = actions.get(action) ?? { outcomes: {}, ms: Array<number>(LATENCY_MS.length + 1).fill(0) };
  c.outcomes[outcome] = (c.outcomes[outcome] ?? 0) + 1;
  c.ms[bucketOf(ms)]! += 1;
  actions.set(action, c);
}

/** The live stream reset (the log moved past what it could replay) or dropped (the browser saw it fail). */
export function recordStream(what: "reset" | "drop"): void {
  starting();
  if (what === "reset") live.resets++;
  else live.drops++;
}

/** What was counted since the last post, taken; null when nothing was. */
export function takeCounts() {
  if (isEmpty()) return null;
  const out = { age_s: Math.round((performance.now() - began) / 1000), actions: [...actions].map(([action, c]) => ({ action, outcomes: c.outcomes, ms: c.ms })), live };
  actions = new Map();
  live = { visible_s: 0, polling_s: 0, resets: 0, drops: 0 };
  return out;
}

function post(): void {
  const body = takeCounts();
  if (!body) return;
  // A plain request outside the Board's client: it must never show "Reconnecting" or end the session, and is never timed itself.
  // ignore: counts that fail to post are not counted again.
  void fetch("/api/telemetry/board-health", { method: "POST", credentials: "same-origin", keepalive: true, headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
}

/** Samples visibility and the live stream every 10 s and posts once a minute (and when the page is hidden). `streaming`: events.ts `live`. */
export function watchBoardHealth(streaming: () => boolean): () => void {
  const sample = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    starting();
    live.visible_s += SAMPLE_MS / 1000;
    if (!streaming()) live.polling_s += SAMPLE_MS / 1000;
  }, SAMPLE_MS);
  const flush = setInterval(post, FLUSH_MS);
  const hidden = () => document.visibilityState === "hidden" && post();
  document.addEventListener("visibilitychange", hidden);
  return () => {
    clearInterval(sample);
    clearInterval(flush);
    document.removeEventListener("visibilitychange", hidden);
  };
}

/** For tests: start over. */
export function resetBoardHealthForTest(): void {
  began = performance.now();
  actions = new Map();
  live = { visible_s: 0, polling_s: 0, resets: 0, drops: 0 };
}

import { AsyncLocalStorage } from "node:async_hooks";

// Slack counts calls per method, workspace and app (https://docs.slack.dev/apis/web-api/rate-limits), and a refused call costs a
// pass and pauses the whole account. So a call waits for its method's next slot instead of racing the limit, and a method Slack
// told to wait (`Retry-After`) stays closed to every caller until then. A method not listed here is limited only by what Slack says.
// Calls a minute, under the published tier floor (Tier 3 is "50+") to leave room for agents' reads and the live feed.
const PER_MINUTE: Record<string, number> = {
  "conversations.history": 45,
  "conversations.replies": 45,
  "conversations.info": 45,
  "users.conversations": 45,
  "conversations.members": 90,
  "users.list": 18,
  "reactions.list": 18,
};
// Calls a method takes back to back before pacing starts: a page's threads or a directory's lookups are a burst, which Slack allows.
const BURST = 15;
// What one fetch may spend waiting for slots, in all; past it a call goes without waiting (as it did before pacing) and Slack decides. Only a
// refusal Slack sent (`Retry-After`) refuses a call, and a call outside a fetch (a live event's lookup, an agent's read) never waits.
export const FETCH_WAIT_MS = 20_000;

const spent = new AsyncLocalStorage<{ ms: number }>();
/** Runs a fetch with its own waiting budget. */
export const perFetch = <T>(run: () => T): T => spent.run({ ms: 0 }, run);

const open = new Map<string, number>();
const closed = new Map<string, number>();

/** The wait a call of `method` on `lane` (a credential of an account) has before it may start, or `refused` with how long Slack's own refusal still holds, when that is longer than the call may wait. */
export function slot(lane: string, method: string, now: number = Date.now()): { waitMs: number; refused: boolean } {
  const key = `${lane}|${method}`;
  const store = spent.getStore();
  const left = store ? FETCH_WAIT_MS - store.ms : 0;
  const shut = Math.ceil((closed.get(key) ?? 0) - now);
  if (shut > left) return { waitMs: shut, refused: true };
  const every = PER_MINUTE[method] ? 60_000 / (PER_MINUTE[method] ?? 1) : 0;
  if (!store || every === 0) return { waitMs: Math.max(0, shut), refused: false };
  // `open` is when the budget is next whole; a call may start BURST slots before that.
  const taken = open.get(key) ?? 0;
  const due = Math.max(shut, Math.ceil(taken - BURST * every - now), 0);
  const waitMs = Math.min(left, due);
  store.ms += waitMs;
  // A call that went before its slot (the budget ran out) leaves no debt for the fetches after it.
  open.set(key, waitMs < due ? now + waitMs + BURST * every : Math.max(taken, now) + every);
  return { waitMs, refused: false };
}

/** Slack refused `method` on `lane`: no call of it starts before `afterMs` has passed. */
export function hold(lane: string, method: string, afterMs: number, now: number = Date.now()): void {
  const key = `${lane}|${method}`;
  closed.set(key, Math.max(closed.get(key) ?? 0, now + afterMs));
}

/** How long `method` on `lane` is still closed by a refusal (0 when open). */
export const closedFor = (lane: string, method: string, now: number = Date.now()): number => Math.max(0, Math.ceil((closed.get(`${lane}|${method}`) ?? 0) - now));

export const forgetPace = (): void => (open.clear(), closed.clear());

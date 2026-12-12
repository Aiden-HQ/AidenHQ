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
// A pass holds a worker slot while it waits; a wait longer than this is the pass's rate limit instead (the account pauses and retries it).
export const MAX_WAIT_MS = 20_000;

const open = new Map<string, number>();

/** How long a call of `method` on `lane` (a credential of an account) waits before it may start; the slot is taken. Over `MAX_WAIT_MS` takes none and says how long Slack's budget is out. */
export function slot(lane: string, method: string, now: number = Date.now()): number {
  const key = `${lane}|${method}`;
  const at = Math.max(now, open.get(key) ?? 0);
  if (at - now > MAX_WAIT_MS) return at - now;
  const perMinute = PER_MINUTE[method];
  open.set(key, perMinute ? at + 60_000 / perMinute : at);
  return at - now;
}

/** Slack refused `method` on `lane`: no call of it starts before `afterMs` has passed. */
export function hold(lane: string, method: string, afterMs: number, now: number = Date.now()): void {
  const key = `${lane}|${method}`;
  open.set(key, Math.max(open.get(key) ?? 0, now + afterMs));
}

export const forgetPace = (): void => open.clear();

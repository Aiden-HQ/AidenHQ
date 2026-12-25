import type { AppPort, AppStatus } from "../../launcher/protocol.ts";
import { probeIdentity, type IdentityProbe } from "./app-identity.ts";
import { errText } from "../kinds/index.ts";

// One rollout of an app's generation, for a deploy (apps.ts `apps.rollout`, and `apps.settle` for one a restart cut off) and a
// pull request preview (app-previews.ts) alike: the generation starts, proves itself by its grace, its own door refuses a request
// without the platform's sign-in (the identity gate, on that exact generation), and only then is it routed. A generation that fails
// any of these is never routed: the one it replaced runs again, or, with none to bring back, it stops.

const POLL_MS = 2_000;
// What a failed verdict keeps of the caller's time: the new generation's stop (up to 30 s) and the replaced one's start.
const RESTORE_S = 45;
// How long a restored generation gets to answer healthy again before the failure is said to need a fix forward.
const RESTORED_LOOK_S = 30;
// The identity gate's requests together, on one generation.
const IDENTITY_MS = 30_000;

/**
 * `seen`: what the verdict last saw of the app and whether that answered (a deploy keeps it as the health tick's last look).
 * `open`: the generation served a request without sign-in; `unchecked`: the platform couldn't check it (a preview tries the same head
 * again, never fails it); `superseded`: a newer deploy was asked for while it proved itself, so it was not routed.
 */
export type Verdict = {
  healthy: boolean;
  started: boolean;
  detail?: string;
  identity?: string;
  restored?: boolean;
  forward?: boolean;
  open?: boolean;
  unchecked?: boolean;
  superseded?: boolean;
  seen?: { status: AppStatus; healthy: boolean };
};

/** How one started generation is judged, routed, or undone. */
export type Judging = {
  port: Pick<AppPort, "status" | "request">;
  name: string;
  gen: number;
  /** No health path: proven by staying up, with no restart since `baseline`, through its whole grace. */
  liveness: boolean;
  probes: () => Promise<IdentityProbe[]>;
  forged: () => string;
  /** Routes the proven generation at `address`; answers why not, when it can't (`superseded`: a newer deploy replaced it). */
  route(address: string): Promise<string | { superseded: string } | undefined>;
  /** What a failed verdict brings back (the generation it replaced, kept by the launcher); absent, the failed one is retired. */
  restore?: { gen: number; run(): Promise<unknown> } | undefined;
  retire(): Promise<void>;
  /** Tests: how long a restored generation gets to answer again (default `RESTORED_LOOK_S`). */
  restoredLookMs?: number;
};

/** The health wait: the app's grace (or a caller's shorter one), ending early enough to leave the restore its time. */
const graceFor = (o: { grace: number; shorter?: number | undefined; leftS: number }): number => Math.max(Math.min(o.grace, o.shorter ?? Infinity, o.leftS - RESTORE_S), 1);

/** The latest a cut-off generation is judged by: its own grace from its start, never past what `until` leaves the restore. */
export const judgeBy = (o: { startedAt: string | null; grace: number; until: number }): number =>
  Math.max(Date.now(), Math.min(o.startedAt ? Date.parse(o.startedAt) + o.grace * 1000 : Date.now(), o.until - RESTORE_S * 1000));

const said = (s: AppStatus | null) => (s ? `${s.state}, restarts ${s.restarts}${s.oom ? ", out of memory" : ""}${s.exitCode !== null ? `, exit ${s.exitCode}` : ""}` : "no container");

/** Starts the generation (`start` answers the launcher's status), then judges it within `until` (ms since epoch). A start that
 *  throws started nothing. */
export async function rollout(o: Judging & { start(): Promise<AppStatus>; grace: number; shorter?: number | undefined; until: number }): Promise<Verdict> {
  let first: AppStatus;
  try {
    first = await o.start();
  } catch (e) {
    return { healthy: false, started: false, detail: errText(e) };
  }
  const graceS = graceFor({ grace: o.grace, shorter: o.shorter, leftS: Math.floor((o.until - Date.now()) / 1000) });
  return judge(o, { baseline: first.restarts, deadline: Date.now() + graceS * 1000, graceS });
}

/** The verdict on a started generation: proven by `deadline`, its door checked, then routed; otherwise failed. */
export async function judge(o: Judging, t: { baseline: number; deadline: number; graceS: number }): Promise<Verdict> {
  const read = () => o.port.status(o.name).catch(() => null);
  const proven = (s: AppStatus | null): s is AppStatus => s?.gen === o.gen && (o.liveness ? s.state === "running" && s.restarts === t.baseline && Date.now() >= t.deadline : s.healthy);
  const crashing = (s: AppStatus | null) => s?.gen === o.gen && s.state === "exited" && s.restarts > 3;
  // ignore: a status read that fails mid-wait counts as not yet proven; the deadline decides.
  let s = await read();
  while (!proven(s) && !crashing(s) && Date.now() < t.deadline) {
    await Bun.sleep(Math.min(POLL_MS, Math.max(t.deadline - Date.now(), 0) + 10));
    s = await read();
  }
  if (!proven(s)) return failed(o, `not healthy after ${t.graceS}s (${said(s)})`);
  // Proven, and routed only while it stays so: up at an address, healthy (or, with no health path, not restarted since).
  const restarts = s.restarts;
  const still = (x: AppStatus | null): x is AppStatus & { address: string } => x?.gen === o.gen && x.state === "running" && !!x.address && (o.liveness ? x.restarts === restarts : x.healthy);
  let gate;
  let now: AppStatus | null;
  let again: AppStatus | null;
  try {
    now = await o.port.status(o.name);
    if (!still(now)) return failed(o, now?.gen === o.gen && now.state === "running" ? `generation ${o.gen} stopped answering healthy` : `app ${o.name} is not running generation ${o.gen}`);
    gate = await probeIdentity({ port: o.port, name: o.name, gen: o.gen, probes: await o.probes(), forged: o.forged(), until: Date.now() + IDENTITY_MS });
    if (!gate.ok) return failed(o, gate.findings.map((f) => f.what).join("; "), { open: gate.open, unchecked: gate.findings[0]?.verdict === "unconfirmed" });
    // Still the same generation, at the same address, as proven: the probes took time.
    again = await o.port.status(o.name);
  } catch (e) {
    return failed(o, `healthy, but not routed: ${errText(e)}`, { unchecked: true });
  }
  const address = now.address;
  if (!still(again) || again.address !== address) return failed(o, `generation ${o.gen} changed while its identity was checked`);
  let refused: string | { superseded: string } | undefined;
  try {
    refused = await o.route(address);
  } catch (e) {
    return failed(o, `healthy, but not routed: ${errText(e)}`);
  }
  if (typeof refused === "string") return failed(o, refused);
  if (refused) return failed(o, refused.superseded, { superseded: true });
  return { healthy: true, started: true, identity: gate.findings.map((f) => f.what).join("; "), seen: { status: s, healthy: true } };
}

/** A started generation that failed its verdict: the one it replaced serves again, checked for a short while, or it is retired. */
export async function failed(o: Judging, detail: string, x: { open?: boolean; unchecked?: boolean; superseded?: boolean } = {}): Promise<Verdict> {
  const retire = async () => {
    try {
      await o.retire();
      return "";
    } catch (e) {
      return ` (stopping generation ${o.gen} failed: ${errText(e)})`;
    }
  };
  const back = o.restore;
  if (!back) return { healthy: false, started: true, detail: `${detail}${await retire()}`, restored: false, forward: false, ...x };
  try {
    await back.run();
  } catch (e) {
    // Nothing kept to restore (an app whose two generations don't fit its network), or the restore failed: the new one stops.
    return { healthy: false, started: true, detail: `${detail}; the previous generation could not be restored (${errText(e).slice(0, 200)})${await retire()}`, restored: false, forward: false, ...x };
  }
  // Back at its own address, under its own credential: it must answer as it did.
  const up = (s: AppStatus | null) => s?.gen === back.gen && (o.liveness ? s.state === "running" : s.healthy);
  const until = Date.now() + (o.restoredLookMs ?? RESTORED_LOOK_S * 1000);
  let s = await o.port.status(o.name).catch(() => null);
  while (!up(s) && Date.now() < until) {
    await Bun.sleep(Math.min(POLL_MS, Math.max(until - Date.now(), 0)));
    s = await o.port.status(o.name).catch(() => null);
  }
  const ok = up(s);
  const note = ok
    ? `; generation ${back.gen} serves again`
    : `; generation ${back.gen} was started again but isn't answering healthy (the failed start may have changed the app's data): the fix goes forward, with a new deploy`;
  return { healthy: false, started: true, detail: `${detail}${note}`, restored: true, forward: !ok, ...x, ...(s ? { seen: { status: s, healthy: ok } } : {}) };
}

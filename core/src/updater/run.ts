// The upgrade shell (plan p7 "Updater state machine"): records each phase in state.json before its step, asks the Host to do
// it, and feeds the result to the reducer. The rollback rule: before `reopening` a failure goes back to the previous release;
// from `reopening` on it only recovers forward. Callers hold the updater lock (withLock) around runUpgrade and resume.
import { createHash } from "node:crypto";
import { DRAIN_MS, errText } from "../kinds/index.ts";
import { closeSync, fsyncSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { KEEP } from "./dumps.ts";
import { NIGHT_RETRIES, type CoreManifest, type Phase, type Retry, type StepResult, type UpdaterState, compareCore, dumpDue, interruption, isDev, next, phaseRow, phaseSeconds, preflight, preStopFailure, resumeAction, runningOf, settled } from "./decide.ts";
import { BOX_NET, PROJECT } from "./compose.ts";
import { Refused, causeOf, type ReleaseSource } from "./manifest.ts";
import { ROUTE_CAUSE, routeOpen } from "./overdue.ts";
import { Busy, type StateStore, nodeFs, openEpisodes, withLock } from "./state.ts";

/** What the updater does to the host. Each method throws on failure; the step's result carries the message. */
export interface Host {
  pull(images: string[]): Promise<void>;
  /** The running kernel stops starting work (`POST /v1/drain`, idempotent; the board keeps serving), bounded by `timeoutMs`. Throws
   * when the kernel did not take it. */
  drain(timeoutMs: number): Promise<void>;
  /** The running kernel's work in flight (`GET /v1/busy`), bounded by `timeoutMs`; undefined when it cannot be read. */
  busy(timeoutMs: number): Promise<number | undefined>;
  /** Stop `kernel` and `launcher` (SIGTERM, 30 s grace; a kernel drained first spends only what is left of its DRAIN_MS). A host that
   * can read them returns each container's stop time. */
  stop(): Promise<Stopped[] | void>;
  /** Every database writer stops before a dump a rollback may restore: every service but Postgres and the app boxes, the running
   * apps recorded first (`resumeApps` starts them again); `all` stops every launcher box too, before a restore drops the database
   * under them. Idempotent. Like `stop`, it may return each container's stop time. */
  quiesce(o?: { all?: boolean }): Promise<Stopped[] | void>;
  /** The apps `quiesce` stopped, started again; the ones that did not start, with Docker's reason. The record stays until all did. */
  resumeApps(): Promise<string[]>;
  /** Postgres accepts connections within the time (false when it does not). */
  dbReady(timeoutMs: number): Promise<boolean>;
  /** Returns once no restore this updater started (dropdb, pg_restore) still runs. */
  restoreEnded(): Promise<void>;
  /** What can run while the new kernel is held, checked before anything opens: the launcher and every reserved service the release
   * rendered are running, and the board's loopback route answers with this release's held (or, for a force run, ready) identity.
   * Throws naming the first failed check. */
  heldChecks(release: string, force: boolean): Promise<void>;
  /** Why the loopback port for the launcher's direct kernel route is unavailable, or undefined when it is free or already this install's kernel. */
  directPortConflict(): Promise<string | undefined>;
  /** The pre-upgrade dump: written as a new generation, checked, then published (the newest `KEEP` generations stay); a failure leaves
   *  the published one. `into` another dumps folder (the owner's backup, which keeps one); `add` writes more files into the generation
   *  (given its digest) before it is published. */
  dump(of?: CoreManifest, o?: { into?: string; add?(gen: string, sha256: string): Promise<void> }): Promise<void>;
  /** Drop the pre-upgrade dump generations beyond the newest `keep` (the current one always stays): the room check's way of making
   *  space for the next dump, before any writer stops. */
  pruneDumps(keep: number): Promise<void>;
  /** Drop and recreate the database, then restore the published dump into it (from the folder `from` when a backup is restored, or
   *  the retained generation named `generation`; the current one by default). */
  restoreDump(o?: { roles?: boolean; from?: string; generation?: string }): Promise<void>;
  /** The target image's `migrate`, run beside the stopped kernel. */
  migrate(image: string): Promise<void>;
  /** Returns once no migrator this updater started is still running (it outlives a killed updater or a lost reply). */
  migrationEnded(): Promise<void>;
  /** How many migrations core_meta.migrations holds (0 when the table is absent). */
  installedSchema(): Promise<number>;
  /** Render compose with this release's digests and start it; `core` starts only the release's reserved services (a run that
   * quiesced the writers keeps the module services down until the reopen decision). */
  up(release: CoreManifest, o?: { force?: boolean; core?: boolean }): Promise<void>;
  /** The held kernel passed its gate (`aidenhq prepared`) within the time. */
  prepared(timeoutMs: number): Promise<void>;
  /** `aidenhq open --release <r>` on the target image: inserts its reopen row (idempotent). */
  open(release: string): Promise<void>;
  /** /ready answered 200 within the time. */
  ready(timeoutMs: number): Promise<void>;
  disk(): Promise<{ free: number; total: number }>;
  dbBytes(): Promise<number>;
  missingImageBytes(images: string[]): Promise<number>;
  /** The release's images this install runs (module-services.ts `neededImages`). */
  images(release: CoreManifest): Promise<string[]>;
  /** Whether the target image packages other official-module migrations than the running one (they run at the kernel's start, so
   * they need the pre-upgrade dump as core migrations do). An image that cannot say counts as different. */
  moduleMigrationsChanged(from: CoreManifest, to: CoreManifest): Promise<boolean>;
  /** `sha256:<hex>` of the running updater binary (a platform's: its release's own). */
  selfDigest(): Promise<string>;
  /** `sha256:<hex>` of the binary installed at the updater's path, which differs from `selfDigest()` once another updater
   *  replaced it under this process (a platform's: its release's own, as the platform rolls out the image). */
  installedDigest(): Promise<string>;
  /** What only a server's updater does (a platform's host has none: the platform updates it, so no night retries a failed update
   * and no Update now exists). */
  server?: ServerSteps;
  /** Reads of what a person sees, for the run's record only: never a step's outcome. */
  probes?: Probes;
}

export type Stopped = { name: string; s: number; code: number };

/** Read from outside the kernel, the way a person meets it. */
export interface Probes {
  /** The release the board's `/ready` answers as ready, or null (no answer, held, down). */
  board(): Promise<string | null>;
  /** Every app the last `resumeApps` started answers on its health path (any HTTP answer); null when it started none. */
  apps(): Promise<boolean | null>;
  /** When the kernel first started an agent attempt at or after `since` (ISO), or null when it has not. */
  claimed(since: string): Promise<string | null>;
}

/** A server's own steps: replacing its updater binary and the host's packages before an update, and after one the route check and
 * the images' prune. */
export interface ServerSteps {
  verifyRoute(): Promise<{ ok: true } | { ok: false; hop: string }>;
  /** The reclaim ladder's reserve rung for these releases (reclaim.ts), or its settle rung with `cache: false`: images only, as an
   * update's settle does. */
  prune(keep: CoreManifest[], o?: { cache?: boolean }): Promise<void>;
  /** Converge the host's Docker, containerd, compose plugins and runsc to this release's pins (tailscale only where it is
   * already installed). Throws on any apt failure; with sandbox work live the restart would stop it, so it records the
   * convergence as pending and returns, and a later idle pass runs it. */
  packages(): Promise<void>;
  /** Replace the updater binary with the release's (replaceBinary): a dev build's is the one it compiled. */
  selfReplace(release: string, sha256: string): Promise<void>;
  /** The launcher's listeners that their callers can't reach (a host firewall drops them): `box` from the box network, `control`
   *  from the kernel. Empty when both answer or no launcher runs; throws when the probe itself could not run. */
  launcherReach?(release: CoreManifest): Promise<{ leg: "box" | "control"; iface: string | null }[]>;
}

/** The updater replaced its binary: the process exits with EXIT_RESTART and systemd starts the new one, which resumes. */
export class Restart extends Error {}
/** A newer-format release replaced the binary: the caller runs the same command again, by the new one. */
export class SelfUpdated extends Error {}
/** The package step failed and could not start back app boxes it stopped: the host is not untouched. */
export class AppsStopped extends Error {}
export const EXIT_RESTART = 75;
/** The binary to run the command again with after it replaced itself: its installed path. Once a file is renamed over the running
 * binary, Linux names the running one `<path> (deleted)` (what `process.execPath` reads), and the new binary is at `<path>`. */
export const rerunPath = (execPath: string): string => execPath.replace(/ \(deleted\)$/, "");
/** Runs this command again by the binary now at this binary's installed path (it replaced itself); the rerun's exit code. `self` is
 * `rerunPath(process.execPath)` read at start, before the swap. */
export const rerunSelf = (self: string, args: string[]): number =>
  Bun.spawnSync([rerunPath(self), ...args], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 1;
/** A step whose outcome could not be read, or that needs a database that is not up yet: the run stops at its recorded phase and the
 * next attempt (the resume loop's retry) decides. */
export class Uncertain extends Error {}
const DB_WAIT_MS = 120_000;
const GATE_MS = 180_000;
/** How often `draining` reads the kernel's work in flight. */
const BUSY_POLL_MS = 250;
/** How often the board and the apps are read for the run's record. */
const WATCH_MS = 500;

export const archKey = (): "linux-amd64" | "linux-arm64" => (process.arch === "arm64" ? "linux-arm64" : "linux-amd64");
/** Where a dev build keeps the updater it compiled, beside its manifest, until the run's self-update installs it (`replaceBinary`
 *  reads it under the release asset's own name). */
export const devUpdaterFile = (dir: string, release: string, arch: ReturnType<typeof archKey>): string => join(dir, `${release}-aidenhq-updater-${arch}`);
/** An alert id: once per attempt (a resumed step never tells twice; a retry of the same release tells again). */
const said = (s: UpdaterState, what: string) => `${s.to.release}:${s.attempt}:${what}`;
/** An update incident (incident-contract.md): cause `update:<what>`, the attempt its episode. Its id is `<cause>:<episode>`. */
const incident = (store: StateStore, s: UpdaterState, what: string, text: string, critical = false) =>
  store.alert(`update:${what}:${s.attempt}`, text, "alert", { cause: `update:${what}`, episode: s.attempt, ...(critical ? { severity: "critical" as const } : {}) });

// A server's own settle: the route is checked (a miss records the failed hop and leaves the configured exposure alone: an update does
// not change it), then the prune. Returns the failed hop.
async function serverSettle(host: Host, server: ServerSteps, store: StateStore, s: UpdaterState): Promise<string | null> {
  const r = s.to.release;
  let hop: string | null = null;
  try {
    const route = await server.verifyRoute();
    if (!route.ok) hop = route.hop;
  } catch (e) {
    hop = `the route check failed: ${errText(e)}`;
  }
  // The board's route cause, whoever raised it (overdue.ts `routeWatch`): one open episode at a time, resolved by the next verified check.
  if (hop && !routeOpen(openEpisodes(await store.alerts()))) await store.alert(`${ROUTE_CAUSE}:${s.attempt}`, `${r} is installed and serving, but its route failed (${hop}). The board keeps its configured address; the route is checked again every 15 minutes until it answers.`, "alert", { cause: ROUTE_CAUSE, episode: s.attempt });
  await launcherReach(server, store, s);
  try {
    await server.prune(s.from ? [s.to, s.from] : [s.to], { cache: false });
  } catch (e) {
    await incident(store, s, "prune", `Pruning old images after ${s.to.release} failed: ${errText(e)}`);
  }
  return hop;
}

const REACH_CAUSE = "launcher-reach";
const LEGS = { box: { who: "agent computers", port: BOX_NET.boxPort }, control: { who: "the kernel", port: BOX_NET.controlPort } };

// Installed and settled: the launcher's listeners must answer their callers, or every agent run fails. An unreachable one is the
// owner's to fix (a host firewall), raised once per episode and never a rollback; the next settle that reaches both resolves it.
async function launcherReach(server: ServerSteps, store: StateStore, s: UpdaterState): Promise<void> {
  let legs: Awaited<ReturnType<NonNullable<ServerSteps["launcherReach"]>>>;
  try {
    if (!server.launcherReach) return;
    legs = await server.launcherReach(s.to);
  } catch (e) {
    console.error("updater: probing the launcher's listeners failed", e);
    return;
  }
  const alerts = await store.alerts();
  const open = openEpisodes(alerts).get(REACH_CAUSE);
  if (!legs.length) {
    if (open !== undefined) await store.alert(`${REACH_CAUSE}:${open}:resolved`, "Agent computers reach AidenHQ on this server again.", "resolved", { cause: REACH_CAUSE, episode: open });
    return;
  }
  const blocked = legs.map((l) => `from ${LEGS[l.leg].who}${l.iface ? ` (interface ${l.iface})` : ""} to ${BOX_NET.gateway} port ${LEGS[l.leg].port}`).join(", and ");
  // A bridge Docker could not name (its network unreadable) gets no command to paste, only where to find it.
  const fixes = legs.map((l) =>
    l.iface
      ? `\`sudo ufw insert 1 allow in on ${l.iface} to ${BOX_NET.gateway} port ${LEGS[l.leg].port} proto tcp\``
      : `allow port ${LEGS[l.leg].port} in on the kernel's bridge (br- and the first 12 characters of \`docker network inspect ${PROJECT}_internal -f '{{.Id}}'\`)`,
  );
  const text = `Agent runs on this server fail: a host firewall drops traffic ${blocked}. AidenHQ allows this in ufw itself, so another firewall, or a ufw deny rule listed before its allow, blocks it. Allow that TCP traffic ahead of any deny (with ufw: ${fixes.join(", and ")}); the next update checks again.`;
  if (open !== undefined) {
    // Still told as it is: nothing new. What is blocked changed: the old episode ends and this one says what is blocked now.
    if (alerts.find((a) => a.id === `${REACH_CAUSE}:${open}`)?.text === text) return;
    await store.alert(`${REACH_CAUSE}:${open}:resolved`, "What blocks agent computers on this server changed; the new alert says what to allow.", "resolved", { cause: REACH_CAUSE, episode: open });
  }
  // The episode names what is blocked too, so a resumed settle of the same attempt that finds it changed raises a new one.
  const episode = `${s.attempt}/${legs.map((l) => `${l.leg}@${l.iface ?? "unknown"}`).join("+")}`;
  await store.alert(`${REACH_CAUSE}:${episode}`, text, "alert", { cause: REACH_CAUSE, episode });
  await store.problem?.("box_network", `${s.to.release}:${s.attempt}`).catch((e: unknown) => console.error("updater: journaling the launcher problem failed", e));
}

/** The room check for a due dump, which keeps `KEEP` generations: the older ones beyond `KEEP - 1` go first (so the new one makes
 * `KEEP`), and when the disk is still short only the current one stays before the check refuses. All of it while the old release
 * serves: nothing is stopped yet, and the current generation, the one a rollback restores, is never touched. */
async function ensureDumpRoom(host: Host, check: () => Promise<ReturnType<typeof preflight>>): Promise<ReturnType<typeof preflight>> {
  await host.pruneDumps(KEEP - 1);
  const pf = await check();
  if (pf.ok) return pf;
  await host.pruneDumps(1);
  return check();
}

// After mark-good: the writers a dump-bearing run held start again, then a server settles its own (`serverSettle`).
async function settle(host: Host, store: StateStore, s: UpdaterState, run: Run): Promise<string | null> {
  const { rec } = run;
  const r = s.to.release;
  if (s.dumpDue) {
    // The release is open and ready: a module service or an app that will not start is its own problem, raised for the fleet,
    // never a reason to go back to `reopening` (the kernel already answers).
    try {
      await host.up(s.to);
    } catch (e) {
      await incident(store, s, "module-start", `${r} is installed and serving, but starting its module services after the update failed (${errText(e)}).`);
    }
  }
  // Every app an update stopped and that is still recorded (this run's dump, or an earlier attempt that ended before it could
  // restart them, such as a failed_forward its repair now fixes) starts once the release answers.
  const failed = await host.resumeApps().catch((e: unknown) => [errText(e)]);
  if (failed.length) await incident(store, s, "app-start", `${r} is installed, but ${failed.length} app${failed.length === 1 ? "" : "s"} stopped for an update did not start again: ${failed.join("; ")}.`);
  // The apps the update stopped are read until they answer, alongside the rest of the settle and never past it.
  const probes = host.probes;
  let none = false;
  const apps =
    probes && !rec.marks.apps
      ? watchFor(
          run,
          async () => {
            const r = await probes.apps();
            none = r === null;
            return r !== false;
          },
          (at) => {
            if (!none) rec.marks.apps = at;
          },
        )
      : undefined;
  let hop: string | null;
  try {
    hop = host.server ? await serverSettle(host, host.server, store, s) : null;
  } finally {
    await apps?.stop();
  }
  const since = s.phases?.reopening;
  if (probes && since && !rec.marks.work) {
    // ignore: an unreadable claim is left out of the record; it never fails the settle.
    const at = await probes.claimed(since).catch(() => null);
    if (at) rec.marks.work = at;
  }
  // This run settled the release: a failure an earlier attempt raised is over (and an app or module start an earlier attempt could not
  // make, once this run's own starts went through).
  const open = openEpisodes(await store.alerts());
  for (const what of ["failed", "failed_forward", "failed_hard", "module-start", "app-start"]) {
    const episode = open.get(`update:${what}`);
    if (episode === undefined || episode === s.attempt) continue;
    await store.alert(`update:${what}:${episode}:resolved`, `${r} is installed and answering.`, "resolved", { cause: `update:${what}`, episode });
  }
  // The board's first answer, if the watch's last read came just before it: the notice and the record name the real interruption.
  if (probes && s.from && !rec.marks.board_back) {
    const at = run.now().toISOString();
    // ignore: an unread board leaves the phase-based dark time in the notice.
    if ((await probes.board().catch(() => null)) === s.to.release && !rec.marks.board_back) rec.marks.board_back = at;
  }
  // A fresh install (no release was running before) is not an update: it announces nothing here.
  const dark = interruption({ ...s, marks: rec.marks }).board ?? phaseSeconds(s, s.phases?.good ?? s.at).dark;
  if (s.from) await store.alert(said(s, "good"), `AidenHQ is updated to ${s.to.release}${dark !== undefined ? ` (the board was down ${dark} s)` : ""}.`, "info");
  return hop;
}

type Clock = { now: () => Date; sleep: (ms: number) => Promise<void> };
/** What this process saw of the run, merged into the state at its next write (drive is the only writer). */
type Seen = { marks: NonNullable<UpdaterState["marks"]>; stops?: Stopped[] };
/** `phase`: the one drive is on now. */
type Run = Clock & { rec: Seen; phase: Phase };

// Reads `ok` every WATCH_MS until it holds (then `seen` gets the time of that read) or `stop` is called. A read that throws is a no.
function watchFor(clock: Clock, ok: () => Promise<boolean>, seen: (at: string) => void): { stop(): Promise<void> } {
  let on = true;
  const loop = (async () => {
    while (on) {
      const at = clock.now().toISOString();
      // ignore: a read that fails is a no; the next one asks again.
      if (await ok().catch(() => false)) return seen(at);
      if (on) await clock.sleep(WATCH_MS);
    }
  })();
  return { stop: () => ((on = false), loop) };
}

// The board as a person meets it, from `draining` on: the last read the running release answered, and the first the target
// answered after it. A force run's release is both, so there an answer counts as the target's only after a miss once the new
// containers started.
function watchBoard(probes: Probes, run: Run, s: UpdaterState): { stop(): Promise<void> } {
  const { rec } = run;
  let missed = false;
  return watchFor(
    run,
    async () => {
      const at = run.now().toISOString();
      // ignore: no answer is what a miss is.
      const r = await probes.board().catch(() => null);
      if (r === null) {
        missed = true;
        return false;
      }
      if (r !== s.from?.release) return r === s.to.release;
      if (missed && r === s.to.release && RESTARTED.has(run.phase)) return true;
      rec.marks.board_last = at;
      missed = false;
      return false;
    },
    (at) => (rec.marks.board_back = at),
  );
}

// The kernel finishes its work in flight while the board still serves: it is paused, then the stop follows once nothing runs or
// the phase's one deadline (its first start, persisted before this step, plus DRAIN_MS) has passed. A resume keeps that deadline
// and asks again (the pause is idempotent). Nothing here fails the update: a kernel that did not take the pause is stopped at once
// (its SIGTERM drain gets the whole grace, as before), and an unreadable count waits on to the deadline.
async function drainKernel(host: Host, s: UpdaterState, clock: Clock): Promise<void> {
  const started = Date.parse(s.phases?.draining ?? "");
  const by = Number.isNaN(started) ? 0 : started + DRAIN_MS;
  const left = () => by - clock.now().getTime();
  try {
    await host.drain(Math.max(1_000, Math.min(10_000, left())));
  } catch (e) {
    console.error(`updater: draining the kernel failed (${errText(e)}); it is stopped now`);
    return;
  }
  while (left() > 0) {
    const busy = await host.busy(Math.max(1_000, Math.min(5_000, left()))).catch(() => undefined);
    if (busy === 0) return;
    await clock.sleep(Math.min(BUSY_POLL_MS, Math.max(0, left())));
  }
}

async function step(host: Host, store: StateStore, s: UpdaterState, run: Run): Promise<StepResult> {
  // A database that does not answer yet (a boot, a restarting Postgres) is not this step failing: it waits, and if Postgres stays
  // down the phase is kept for the resume loop's next try.
  const dbDown = async () => phaseRow(s.phase)?.needsDb === true && !(await host.dbReady(DB_WAIT_MS));
  if (await dbDown()) throw new Uncertain(`the database did not answer within ${DB_WAIT_MS / 1000} s`);
  try {
    switch (s.phase) {
      case "verified": {
        const want = s.to.updater[archKey()];
        if ((await host.selfDigest()) === want) {
          // The release's own binary carries its pins; a first install has already converged them.
          if (s.from) await host.server?.packages();
          return { ok: true };
        }
        // A platform's host is the release the platform rolled out: a run for another release never goes on.
        const server = host.server;
        if (!server) return { ok: false, why: `the platform runs another release than ${s.to.release}: it replaces this host's image, never the host itself` };
        if (s.replaced) return { ok: false, why: `the updater replaced itself but is still not ${s.to.release}'s binary` };
        await server.selfReplace(s.to.release, want);
        return { ok: true, restart: true };
      }
      case "preflight": {
        const conflict = await host.directPortConflict();
        if (conflict) return { ok: false, why: conflict };
        const due = dumpDue(s.to, await host.installedSchema());
        const missingImages = await host.missingImageBytes(await host.images(s.to));
        const check = async () => preflight({ ...(await host.disk()), missingImages, dbBytes: due ? await host.dbBytes() : 0, dumpDue: due });
        const pf = due ? await ensureDumpRoom(host, check) : await check();
        return pf.ok ? { ok: true, dumpDue: due } : pf;
      }
      case "pulled":
        await host.pull(await host.images(s.to));
        if (!s.dumpDue && s.from && (await host.moduleMigrationsChanged(s.from, s.to))) {
          // A module's migration makes the dump due after preflight reserved none: its room is checked now, while the old release serves.
          const pf = await ensureDumpRoom(host, async () => preflight({ ...(await host.disk()), missingImages: 0, dbBytes: await host.dbBytes(), dumpDue: true }));
          return pf.ok ? { ok: true, dumpDue: true } : { ...pf, as: "preflight" };
        }
        break;
      case "draining":
        await drainKernel(host, s, run);
        break;
      // A dump a rollback may restore is taken with every writer stopped, and they stay stopped until the reopen decision.
      case "stopped": {
        const stops = s.dumpDue ? await host.quiesce() : await host.stop();
        if (stops) run.rec.stops = stops;
        break;
      }
      case "dumped":
        await host.dump();
        break;
      case "migrated":
        try {
          await host.migrate(s.to.images.aidenhq ?? "");
        } catch (e) {
          // With none due the failure stands (a still-running migrator has nothing to apply). With migrations due, a lost reply
          // is not a failed migration: once the migrator has ended the schema says whether it applied; if that cannot be read,
          // the state stays `migrated` (Uncertain) for the next start.
          if (!s.coreDue) throw e;
          const installed = await host.migrationEnded().then(() => host.installedSchema()).catch((u: unknown) => {
            throw new Uncertain(`the migration's outcome is unknown (${errText(e)}; ${errText(u)})`);
          });
          if (installed !== s.to.schema) throw e;
        }
        break;
      case "started":
        await host.up(s.to, { force: s.force, core: s.dumpDue });
        break;
      case "prepared":
        await host.prepared(GATE_MS);
        await host.heldChecks(s.to.release, s.force);
        break;
      // A lost reply from open may still have written the row: /ready decides. A run resumed after it reopened (a kill in settle)
      // starts the release's services again first.
      case "reopening": {
        if (s.phases?.good) await host.up(s.to);
        const opened = await host.open(s.to.release).then(() => null, (e: unknown) => errText(e));
        await host.ready(GATE_MS).catch((e: unknown) => {
          throw new Error(opened ? `${opened}; /ready: ${errText(e)}` : errText(e));
        });
        break;
      }
      case "good":
        return { ok: true, routeHop: await settle(host, store, s, run) };
      // Every writer stopped again (a replay after a kill), and any restore a killed attempt left running has ended, before the
      // database is dropped and restored.
      case "rollback":
        if (s.dumped) {
          await host.quiesce({ all: true });
          await host.restoreEnded();
          await host.restoreDump();
        } else await host.stop();
        break;
      // The previous release (its reopen row is in its database) opens by itself.
      case "restored":
      case "reverting":
        if (s.from) {
          // A restore replaced the database, the key and every projected file: the stopped containers must be made again on them.
          await host.up(s.from, { force: true });
          await host.ready(GATE_MS);
          const failed = await host.resumeApps();
          if (failed.length) await incident(store, s, "app-start", `${s.from.release} is running again, but ${failed.length} app${failed.length === 1 ? "" : "s"} stopped for the update did not start: ${failed.join("; ")}.`);
        }
        break;
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof Uncertain) throw e;
    // Postgres went away during the step: its outcome is the next attempt's to read, never a rollback or a hard failure.
    if (await dbDown()) throw new Uncertain(`the database stopped answering (${errText(e)})`);
    const cause = causeOf(e);
    return { ok: false, why: errText(e), ...(e instanceof AppsStopped ? { appsStopped: true } : {}), ...(cause ? { cause } : {}) };
  }
}

/** What a settled state does to the night's retry record: a success clears it; a failure before anything was switched records or moves
 * it on (a retry that failed again already has its record, so it is not another attempt); any other failure drops it. */
async function keepRetries(store: StateStore, s: UpdaterState, now: () => Date): Promise<void> {
  const release = s.to.release;
  // A dev build is never re-filed: only its owner's root command runs it.
  if (isDev(release)) return;
  if (s.phase === "good") return store.retryClear(release);
  if (!preStopFailure(s)) return store.retries().then((all) => (release in all ? store.retryClear(release) : undefined));
  // A repair's rerun is neither the night's nor a new failure: it changes nothing.
  if (s.force) return;
  const seen: Retry | undefined = (await store.retries())[release];
  // This settled state was told already (a resume after the kill): its failure is the record's own.
  if (seen?.at === s.at) return;
  // Only the night's own retry is charged. Any other pre-stop failure (Update now, the root CLI, the installer) starts or moves
  // the schedule without using a nightly retry, so the owner's own tries never exhaust the cap.
  const night = s.nightly;
  // Every failure moves `after` on, even at the cap; `retryFailed` caps `attempts`, so the count stays at the cap while the due
  // time advances.
  if (!night && seen) return store.retryDefer(release, s.at ? new Date(s.at) : now());
  await store.retryFailed(release, s.at ? new Date(s.at) : now());
}

/** The settled run's outcome journaled for product telemetry: a failure there never fails or holds the update. */
async function journal(store: StateStore, s: UpdaterState): Promise<void> {
  try {
    await store.settled?.(s);
  } catch (e) {
    console.error(`updater: journaling the outcome for product telemetry failed: ${errText(e)}`);
  }
}

async function tell(host: Host, store: StateStore, s: UpdaterState) {
  const running = s.from?.release ?? "nothing";
  if (s.phase === "failed" && s.force) return incident(store, s, "failed", `Re-running ${s.to.release} failed (${s.why}). It stays installed but may not be serving.`);
  if (preStopFailure(s) && !s.force) {
    const failed = `The update to ${s.to.release} failed before anything was switched (${s.why}); ${running} keeps running.`;
    if (!host.server) return store.alert(said(s, "failed"), failed);
    // `attempts` counts failed nightly retries, so the record reads 0 after the first failure whoever started it.
    const seen = (await store.retries())[s.to.release]?.attempts ?? 0;
    const next = seen < NIGHT_RETRIES ? `The night tries this again, up to ${NIGHT_RETRIES} nights` : `The night tried it ${NIGHT_RETRIES} times`;
    // The package step can stop app boxes and fail to start them again: the fleet needs the incident as well as the owner's
    // retry notice.
    if (s.appsStopped) await incident(store, s, "failed", `${failed} App boxes the package step could not start again are still down. ${next}; after that Update now does.`);
    return store.alert(said(s, "failed"), `${failed} ${next}; after that Update now does.`);
  }
  if (s.phase === "failed") return incident(store, s, "failed", `The update to ${s.to.release} failed and will not be retried automatically (${s.why}). ${running} keeps running.`);
  if (s.phase === "failed_forward") return incident(store, s, "failed_forward", `${s.to.release} is installed but did not become ready (${s.why}). It stays installed: the fix goes forward.`, true);
  if (s.phase === "failed_hard") return incident(store, s, "failed_hard", `The update to ${s.to.release} failed and ${running} could not be started again (${s.why}). The rollback is not repaired yet, and updates stay pending until it is.`, true);
  return Promise.resolve();
}

// The phases the target's containers run in.
const RESTARTED = new Set<Phase>(["started", "prepared", "reopening", "good"]);
// The phases the board is read through: from the drain to the reopen, on the way forward only.
const WATCHED = new Set<Phase>(["draining", "stopped", "dumped", "migrated", "started", "prepared", "reopening"]);

async function drive(host: Host, store: StateStore, from: UpdaterState, now: () => Date, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<UpdaterState> {
  let s = from;
  const rec: Seen = { marks: { ...s.marks }, ...(s.stops ? { stops: s.stops } : {}) };
  const seen = () => ({ ...(Object.keys(rec.marks).length ? { marks: { ...rec.marks } } : {}), ...(rec.stops ? { stops: rec.stops } : {}) });
  const run: Run = { now, sleep, rec, phase: s.phase };
  let board: { stop(): Promise<void> } | undefined;
  try {
    for (;;) {
      run.phase = s.phase;
      if (!board && WATCHED.has(s.phase) && s.from && host.probes && !rec.marks.board_back) board = watchBoard(host.probes, run, s);
      if (board && !WATCHED.has(s.phase) && s.phase !== "good") await board.stop();
      const at = now().toISOString();
      // A phase's first start stays: a resumed or retried phase keeps it, so its time covers the whole wait.
      s = { ...s, ...seen(), at, phases: s.phases?.[s.phase] ? s.phases : { ...s.phases, [s.phase]: at } };
      await store.write(s);
      if (settled(s)) {
        await journal(store, s);
        await keepRetries(store, s, now);
        await tell(host, store, s);
        return s;
      }
      const r = await step(host, store, s, run);
      // A finish that could not record its alert is left unsettled for the next start, never retried in a loop.
      if (s.phase === "good" && !r.ok) throw new Error(`finishing ${s.to.release} failed: ${r.why}`);
      // The board's first answer is part of the run's record, so the watch ends before the settled state is written.
      if (s.phase === "good") await board?.stop();
      s = next(s, r);
      if (r.ok && r.restart) {
        await store.write({ ...s, ...seen() });
        throw new Restart(`the updater replaced itself for ${s.to.release}`);
      }
    }
  } finally {
    await board?.stop();
  }
}

/** Whether an upgrade is unfinished (recorded and not settled): until it resumes and settles, nothing else changes the host. */
export async function unfinished(store: StateStore): Promise<boolean> {
  const s = await store.read();
  return Boolean(s && !settled(s));
}

/** The updater lock for every host change outside an upgrade (a settings push, a module restart, a prune, a restore): Busy while
 * the lock is held, and also while an upgrade is unfinished, so a change never lands between a resume's retries. */
export async function withSettled<T>(dir: string, store: StateStore, fn: () => Promise<T>): Promise<T> {
  return withLock(dir, async () => {
    const s = await store.read();
    if (s && !settled(s)) throw new Busy(`the update to ${s.to.release} is unfinished (${s.phase}): it resumes first`);
    return fn();
  });
}

type RunOpts = {
  origin: UpdaterState["origin"];
  manifestSha256: string;
  force?: boolean;
  nightly?: boolean;
  /** For a host on a dev build: the newest release its commit contains (dev-build.ts `reached`), which stands for it in `min_from`. */
  reached?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

/** Starts an upgrade to a verified release and runs it to a settled state. */
export async function runUpgrade(host: Host, store: StateStore, target: CoreManifest, o: RunOpts): Promise<UpdaterState> {
  const cur = await store.read();
  if (cur && !settled(cur)) throw new Busy(`the update to ${cur.to.release} is unfinished (${cur.phase}): it resumes first`);
  // The database may be half restored: repair first, so the one good dump is never overwritten by a new run's dump.
  if (cur?.phase === "failed_hard") throw new Refused(`the update to ${cur.to.release} failed hard and its rollback is not repaired yet: the update stays pending`);
  const from = cur ? runningOf(cur) : null;
  const force = o.force === true;
  // A dev build is the owner's own: the kernel (its night, Update now) never installs one or moves a host off one; the root
  // commands do. Their order against a release is the product's git history, which they check (dev-build.ts `forward`).
  const onDev = from !== null && isDev(from.release);
  if ((onDev || isDev(target.release)) && o.origin === "kernel") throw new Refused(onDev ? `this host runs the dev build ${from.release}: this path does not move a dev build, so the update stays pending` : `${target.release} is a dev build: this path does not install a dev build, so the update stays pending`);
  // Outside the root `update --build`, a dev build is only ever re-run (an installer repair), never newly installed.
  if (isDev(target.release) && o.origin !== "cli" && target.release !== from?.release) throw new Refused(`${target.release} is a dev build: this path does not install a dev build, so the update stays pending`);
  if (target.upgrade === "manual" && o.origin !== "install") throw new Refused(`${target.release} is a manual upgrade and stays pending`);
  // A dev build stands for its base release in a later release's prerequisite, or for the newest stop its commit contains.
  const ran = from && (onDev ? (o.reached ?? from.base) : from.release);
  if (ran && target.min_from && compareCore(ran, target.min_from) < 0) throw new Refused(`${target.release} needs ${target.min_from} installed first`);
  if (force && from?.release !== target.release) throw new Refused(`force re-runs only the running release, not ${target.release}`);
  if (!force && from && (onDev || isDev(target.release) ? target.release === from.release : compareCore(target.release, from.release) <= 0)) throw new Refused(`${target.release} is not newer than the running ${from.release}`);
  const now = o.now ?? (() => new Date());
  // Only the kernel's night filing is `nightly`; the root CLI and the installer are the owner's own runs, so their failures
  // never use up a nightly retry.
  const nightly = o.origin === "kernel" && o.nightly === true;
  const start: UpdaterState = { phase: "verified", to: target, from, origin: o.origin, manifestSha256: o.manifestSha256, attempt: now().toISOString(), force, nightly, dumpDue: false, dumped: false, replaced: false, why: null, at: "", phases: {} };
  return drive(host, store, start, now, o.sleep);
}

/** The installer's repair of a failed_hard run: the step that failed runs again (the restore only if the restore itself
 * failed; once the previous release has started, it is only started again). */
export async function repair(host: Host, store: StateStore, now: () => Date = () => new Date(), sleep?: (ms: number) => Promise<void>): Promise<UpdaterState | null> {
  const s = await store.read();
  if (s?.phase !== "failed_hard") return s;
  return drive(host, store, { ...s, phase: s.last }, now, sleep);
}

/** At updater start (a reboot, a kill, the restart after a self-update): carry an unfinished run on from its recorded phase. */
export async function resume(host: Host, store: StateStore, now: () => Date = () => new Date(), sleep?: (ms: number) => Promise<void>): Promise<UpdaterState | null> {
  const s = await store.read();
  if (!s) return s;
  // A failure's alert may not have been recorded before the kill: its id makes telling again a no-op, and its retry record
  // names this attempt already.
  if (settled(s)) return (await journal(store, s), await keepRetries(store, s, now), await tell(host, store, s), s);
  if (s.phase === "migrated") {
    if (!(await host.dbReady(DB_WAIT_MS))) throw new Uncertain(`the database did not answer within ${DB_WAIT_MS / 1000} s`);
    await host.migrationEnded();
  }
  const p: Phase = resumeAction(s, s.phase === "migrated" ? await host.installedSchema() : 0);
  // resumeAction maps an unsettled phase to an in-flight one; the guard only narrows the type.
  if (p === "good" || p === "failed" || p === "failed_forward" || p === "failed_hard") return s;
  // An unsettled `good` had reopened: `reopening` starts its services again first (an older state has no phase times: its last
  // write stands for the reopen).
  const phases = s.phase === "good" ? { ...s.phases, good: s.phases?.good ?? s.at } : s.phases;
  return drive(host, store, { ...s, phase: p, ...(phases ? { phases } : {}) }, now, sleep);
}

/** An executable written whole and fsynced, so a power loss never leaves a half binary behind a later rename. */
function durable(path: string, bytes: Uint8Array) {
  const fd = openSync(path, "w", 0o755);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The self-update: take the release's updater binary (downloaded; a dev build's, the one it compiled into `devBuilds`, removed
 * once installed), check its sha256, run its selftest, keep the old one as .prev and rename the new one over it. The caller exits with
 * EXIT_RESTART. */
export async function replaceBinary(o: { source: ReleaseSource; release: string; sha256: string; bin: string; stateDir: string; devBuilds: string }): Promise<void> {
  const local = isDev(o.release) ? devUpdaterFile(o.devBuilds, o.release, archKey()) : null;
  const bytes = local ? readFileSync(local) : await o.source.asset(o.release, `aidenhq-updater-${archKey()}`);
  const got = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (got !== o.sha256) throw new Error(`the new updater is ${got}, not ${o.sha256}`);
  const fresh = `${o.bin}.new`;
  durable(fresh, bytes);
  const test = Bun.spawnSync([fresh, "selftest", "--dir", o.stateDir], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
  if (test.exitCode !== 0) {
    rmSync(fresh, { force: true });
    throw new Error(`the new updater failed its selftest: ${test.stderr.toString().trim().slice(0, 300)}`);
  }
  durable(`${o.bin}.prev`, readFileSync(o.bin));
  nodeFs.rename(fresh, o.bin);
  nodeFs.fsyncDir(dirname(o.bin));
  if (local) rmSync(local, { force: true });
}

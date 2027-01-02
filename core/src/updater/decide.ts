// The updater's pure decisions: the release manifest and state-file shapes, the upgrade reducer, resume, the release choice,
// the dump rule, preflight and the night window. The shell (run.ts) records the state, calls the Host and feeds results back.
import { z } from "zod";
import { compareCore, reserveBytes } from "../kinds/index.ts";

export { compareCore };

// The new-core release line's names and manifest rules, as aidenhq-distro's .github/core/names.ts and manifest.ts define them.
export const CORE_NAME = /^core-\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)?$/;
/** A dev build: a product main commit the owner built on this host (`update --build`, dev-build.ts). Its manifest never leaves the
 * host, so it is only ever an installed release, never a published one. */
const DEV_NAME = /^dev-[0-9a-f]{12}$/;
export const isDev = (release: string): boolean => DEV_NAME.test(release);
const SHA40 = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF = /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$/;
const IMAGE_REPO = "ghcr.io/aiden-hq/aidenhq";
const OFFICIAL_IMAGES = "ghcr.io/aiden-hq/";
/** Upstream images a release pins by digest, each bound to its one repository; every other image must come from the official
 * registry namespace. */
// Postgres is pgvector's image (task search needs the extension); a release still pinning the stock image installs until the migration runs.
const UPSTREAM: Record<string, string[]> = { postgres: ["docker.io/pgvector/pgvector@", "docker.io/library/postgres@"], caddy: ["docker.io/library/caddy@"], cloudflared: ["docker.io/cloudflare/cloudflared@"] };
// The pins every release carries. cloudflared is only an older release's (a manifest that still names it verifies; none requires it).
const REQUIRED_PINS = ["postgres", "caddy"];
/** The manifest format this updater reads. A higher one is read by a newer updater: self-update first. */
export const FORMAT = 1;

/** The updater binary per architecture; every format keeps this field's shape, so an old updater can always self-update. */
export const UpdaterDigests = z.strictObject({ "linux-amd64": z.string().regex(DIGEST), "linux-arm64": z.string().regex(DIGEST) });

export const CoreManifest = z
  .object({
    release: z.string().refine((r) => CORE_NAME.test(r) || isDev(r), "release is not core-<YYYY.M.D[.N]> or dev-<sha12>"),
    format: z.literal(FORMAT),
    kernel: z.string().regex(SHA40, "kernel is not a full 40-hex product sha"),
    /** A dev build's: the product commit the updater binary it runs was built from (not the dev commit). */
    updater_kernel: z.string().regex(SHA40, "updater_kernel is not a full 40-hex product sha").optional(),
    images: z.record(z.string(), z.string().regex(REF, "an image is not a name@sha256:<digest> reference")),
    foreign: z.record(z.string(), z.unknown()),
    updater: UpdaterDigests,
    /** How many migrations the release packages (applied out of number order, so a count rather than the highest id). */
    schema: z.number().int().nonnegative(),
    min_from: z.string().regex(CORE_NAME).nullable(),
    upgrade: z.enum(["auto", "manual"]),
    notes: z.array(z.string()),
    /** The module API the release's kernel provides (its `MODULE_API`): the kernel checks the install's own modules against it before the update. */
    module_api: z.string().regex(/^\d+\.\d+\.\d+$/, "module_api is MAJOR.MINOR.PATCH").optional(),
    /** A dev build's: the last core release the host ran before it, which stands for it in a release's `min_from`. */
    base: z.string().regex(CORE_NAME).optional(),
  })
  .superRefine((m, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!m.images.aidenhq?.startsWith(`${IMAGE_REPO}@`)) bad(`images.aidenhq must be ${IMAGE_REPO}@sha256:<digest>`);
    for (const [k, v] of Object.entries(m.images)) if (k !== "aidenhq" && v.startsWith(`${IMAGE_REPO}@`)) bad(`images.${k} reuses the aidenhq image`);
    for (const k of REQUIRED_PINS) if (!m.images[k]) bad(`images.${k} (a pinned upstream digest) is missing`);
    if (isDev(m.release)) {
      if (m.release !== `dev-${m.kernel.slice(0, 12)}`) bad("a dev build is named dev-<the first 12 of its kernel sha>");
      if (!m.base || m.min_from !== null) bad("a dev build names its base release and no min_from");
    } else {
      if (m.base !== undefined) bad("only a dev build names a base release");
      if (m.updater_kernel !== undefined) bad("only a dev build names its updater's source commit");
    }
    if (m.min_from !== null && !isDev(m.release) && compareCore(m.min_from, m.release) >= 0) bad("min_from must be a core release strictly earlier than this one");
  });
export type CoreManifest = z.infer<typeof CoreManifest>;

/** The first image a release names outside the official namespace that is not its key's pinned upstream repository. */
export function untrustedImage(m: CoreManifest): string | null {
  for (const [k, v] of Object.entries(m.images)) if (!v.startsWith(OFFICIAL_IMAGES) && !UPSTREAM[k]?.some((u) => v.startsWith(u))) return `images.${k}`;
  return null;
}

// A recorded phase means its step is in progress: run.ts writes the state before it calls the Host for that step.
export const InFlight = z.enum(["verified", "preflight", "pulled", "draining", "stopped", "dumped", "migrated", "started", "prepared", "reopening", "rollback", "restored", "reverting"]);
const Failure = z.enum(["failed", "failed_forward", "failed_hard"]);
export const Phase = z.union([InFlight, z.literal("good"), Failure]);
export type Phase = z.infer<typeof Phase>;

const Run = z.object({
  to: CoreManifest,
  /** The release running before this run (its digests are what a revert starts); null on a fresh install. */
  from: CoreManifest.nullable(),
  /** kernel: its reviewed POST /update; cli: the root CLI; install: the installer. */
  origin: z.enum(["kernel", "cli", "install"]),
  /** sha256 of the published manifest asset this run verified (the update review names the same value). */
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** When this attempt started: alert ids carry it, so a retry of the same release is told again. */
  attempt: z.string(),
  /** Onto the running release (graduation's first cut, repairs): its reopen row exists, so nothing is held and nothing rolls back. */
  force: z.boolean(),
  /** The start was the night's own filing. The owner's Update now (`false`) never counts toward the retry cap. */
  nightly: z.boolean(),
  dumpDue: z.boolean(),
  /** Core migrations are due (set at preflight): the only case where the schema proves a migration ran. `dumpDue` also covers a
   * module's migration. */
  coreDue: z.boolean().optional(),
  dumped: z.boolean(),
  /** The updater replaced its own binary for this run (a second mismatch is a failure, never a loop). */
  replaced: z.boolean(),
  why: z.string().nullable(),
  at: z.string(),
  /** When each phase of this attempt started (ISO), first entry only: a resumed phase keeps its start. `good` is the first
   * `/ready` after reopen, so `good - stopped` is the time the board was dark. Absent from a state an older updater wrote (the
   * installer's newest updater reads a state any stop's updater wrote). */
  phases: z.record(z.string(), z.string()).optional(),
  /** The hop the route check after `good` failed on (the exposure is left as configured); null once it verified. */
  routeHop: z.string().nullable().optional(),
  /** What a person saw, read from outside while the run went on (ISO, each absent until seen): the board's last answer from the
   * running release (`board_last`) and the first from this one (`board_back`), the first agent attempt the new kernel started or woke (`work`), and
   * when the apps the update stopped all answered again (`apps`). */
  marks: z.object({ board_last: z.string(), board_back: z.string(), work: z.string(), apps: z.string() }).partial().optional(),
  /** Each container the stop ended: its seconds from the stop's start to its exit, and its exit code (137: killed at the grace). */
  stops: z.array(z.object({ name: z.string(), s: z.number(), code: z.number() })).optional(),
  /** A pre-stop failure that left app boxes down (the package step could not start them again): the host is not untouched. */
  appsStopped: z.boolean().optional(),
  /** What the failed step's error says went wrong, when it says it (product telemetry's error class). */
  cause: z.enum(["timeout", "network"]).optional(),
});
type Run = z.infer<typeof Run>;
export const UpdaterState = z.discriminatedUnion("phase", [
  Run.extend({ phase: InFlight }),
  Run.extend({ phase: z.literal("good"), settled: z.boolean() }),
  // `last`: the step whose failure settled the run, which repair runs again.
  Run.extend({ phase: Failure, why: z.string(), last: InFlight }),
]);
export type UpdaterState = z.infer<typeof UpdaterState>;

/** `as`: the failure belongs to an earlier check, run late (the pull's dump-space check is preflight's): never a pull failure.
 * `appsStopped`: the package step failed to start back app boxes it stopped, so the failure is not a harmless pre-stop one. */
export type StepResult = { ok: true; dumpDue?: boolean; restart?: boolean; routeHop?: string | null } | { ok: false; why: string; as?: "preflight"; appsStopped?: true; cause?: Run["cause"] };

/** Done: nothing is left to run for this state. */
export const settled = (s: UpdaterState): boolean => (s.phase === "good" ? s.settled : Failure.safeParse(s.phase).success);

/** The release whose containers this state leaves running. */
export const runningOf = (s: UpdaterState): CoreManifest | null =>
  s.phase === "good" || s.phase === "failed_forward" || s.phase === "reopening" ? s.to : s.from;

/** What a server runs before `restore` takes a dump of `from` (docs/operations/restore.md): that release, installed. A dev build was
 *  never published, so it is its base release, installed, then its exact commit built again on top (`update --build`). */
export function restoreSteps(from: CoreManifest): { install: string; build: string | null } {
  if (!isDev(from.release)) return { install: from.release, build: null };
  if (!from.base || from.release !== `dev-${from.kernel.slice(0, 12)}`) throw new Error(`the dump is ${from.release}'s database, but its record names no base release or another commit: it cannot be rebuilt here`);
  return { install: from.base, build: from.kernel };
}

const shellArg = (a: string): string => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`);

/** Why `restore` refuses a dump of `from` on a server that runs another release (`running`), with the steps that restore it on a
 *  clean server (`install`: the release to install in place of a dev build's base the distro no longer publishes). The install leaves that release's own updater, older than the one reading the dump: the newest goes in after it. */
export function restoreRefusal(running: string | null, from: CoreManifest, folder: string, install?: string): string {
  const s = restoreSteps(from);
  const steps = [`\`aidenhq-updater install --release ${install ?? s.install}\``, "the newest updater (docs/operations/restore.md, step 3)", ...(s.build ? [`\`aidenhq-updater update --build ${s.build}\``] : []), `\`aidenhq-updater restore ${shellArg(folder)}\``];
  return `the dump is ${from.release}'s database, and this server runs ${running ?? "no release"}: restore it onto a clean server with ${steps.join(", then ")}`;
}

/** How many nights a release that failed before anything was switched is tried again before it waits for Update now. */
export const NIGHT_RETRIES = 3;
/** A retry waits this long after the failure it follows: past the same night's 05:00 close, so it lands in a later night. */
const RETRY_BACKOFF_MS = 18 * 3_600_000;

/** A metadata read (channel, manifest) and an asset's response headers finish within `timeoutMs`; the ~112 MB asset body gets
 * `bodyMs`; a transient asset failure is retried `retries` times, waiting `backoffMs` before the first (doubling each retry). */
export const ASSET_DOWNLOAD = { timeoutMs: 30_000, bodyMs: 15 * 60_000, retries: 2, backoffMs: 2_000 } as const;

/** The phases that fail before `stop`: nothing was stopped, dumped, migrated or switched, so trying the run again is safe. */
const PRE_STOP = new Set<Phase>(["verified", "preflight", "pulled"]);
export const preStopFailure = (s: UpdaterState): boolean => s.phase === "failed" && PRE_STOP.has(s.last);

/** The durable retry record, `retries.json`: per release, the nightly retries used and when the next one is due. `attempts` counts
 * retries, not the initial failed attempt, so the first failure records 0 and `NIGHT_RETRIES` more are allowed. */
export const Retries = z.record(z.string(), z.object({ attempts: z.number().int().min(0).max(NIGHT_RETRIES), at: z.string(), after: z.string() }));
export type Retries = z.infer<typeof Retries>;
export type Retry = Retries[string];

/** Whether `r`'s backoff has passed: the night may try it again from `after` on. */
const retryDue = (r: Pick<Retry, "after">, now: Date): boolean => now.getTime() >= Date.parse(r.after);

/** The retry records after a pre-stop failure of `release` at `at` (both stores write this): its backoff moves on; `counted` (the
 * night's own retry, or the first failure) adds one attempt up to the cap, else the attempt is not counted and a release with no
 * record gets none. Null when nothing changes: the same settled failure told again (a restart's resume) is not another attempt. */
export function retryAfter(all: Retries, release: string, at: Date, counted: boolean): Retries | null {
  const seen = all[release];
  if (seen?.at === at.toISOString()) return null;
  if (!counted && !seen) return null;
  // No record yet is the initial failure: 0 retries used, not one.
  const attempts = counted ? Math.min((seen?.attempts ?? -1) + 1, NIGHT_RETRIES) : (seen?.attempts ?? 0);
  return { ...all, [release]: { attempts, at: at.toISOString(), after: new Date(at.getTime() + RETRY_BACKOFF_MS).toISOString() } };
}

const MIN = 60_000;
/** The work `verified` did before the asset download grew its budget: selftest, package pins and the digest checks. */
const VERIFIED_OTHER_MS = 10 * MIN;
const ASSET_DOWNLOAD_MS = (ASSET_DOWNLOAD.retries + 1) * (ASSET_DOWNLOAD.timeoutMs + ASSET_DOWNLOAD.bodyMs) + ASSET_DOWNLOAD.backoffMs * (2 ** ASSET_DOWNLOAD.retries - 1);
/** `verified` may download the updater binary `retries + 1` times, then run that other work. */
const VERIFIED_DEADLINE_MS = Math.ceil((ASSET_DOWNLOAD_MS + VERIFIED_OTHER_MS) / MIN) * MIN;
type Running = z.infer<typeof InFlight>;
type Row = {
  /** The phase after this one's step succeeds (`next` decides `pulled` and `stopped` from the run, and a finished revert fails). */
  next: Running | "good" | "failed";
  /** The phase after its step fails (a force run's start never rolls back: `next`). Absent: it never fails (`draining`, `good`). */
  onFail?: "rollback" | "reverting" | z.infer<typeof Failure>;
  /** Its step reads or writes the database: a failure while Postgres does not answer is not the step's failure. */
  needsDb: boolean;
  /** The old release no longer serves and the new one not yet: the health loop's down alerts wait. */
  dark: boolean;
  /** Past this the phase is stuck, not slow (overdue.ts): an upper bound from the step's own timeouts. */
  deadlineMs?: number;
};
/** Every phase a run records, in one table. `good` reopened and settles: its own rules are in `next`. */
const PHASES: Record<Running | "good", Row> = {
  verified: { next: "preflight", onFail: "failed", needsDb: false, dark: false, deadlineMs: VERIFIED_DEADLINE_MS },
  preflight: { next: "pulled", onFail: "failed", needsDb: true, dark: false, deadlineMs: 10 * MIN },
  pulled: { next: "draining", onFail: "failed", needsDb: false, dark: false, deadlineMs: 45 * MIN },
  // Its own deadline is DRAIN_MS from its first start (run.ts `drainKernel`), kept across a restart.
  draining: { next: "stopped", needsDb: false, dark: false },
  stopped: { next: "migrated", onFail: "reverting", needsDb: false, dark: true, deadlineMs: 5 * MIN },
  dumped: { next: "migrated", onFail: "reverting", needsDb: true, dark: true, deadlineMs: 45 * MIN },
  migrated: { next: "started", onFail: "reverting", needsDb: true, dark: true, deadlineMs: 30 * MIN },
  started: { next: "prepared", onFail: "rollback", needsDb: true, dark: true, deadlineMs: 10 * MIN },
  prepared: { next: "reopening", onFail: "rollback", needsDb: true, dark: true, deadlineMs: 5 * MIN },
  reopening: { next: "good", onFail: "failed_forward", needsDb: true, dark: true, deadlineMs: 5 * MIN },
  good: { next: "good", needsDb: true, dark: false, deadlineMs: 30 * MIN },
  rollback: { next: "restored", onFail: "failed_hard", needsDb: true, dark: true, deadlineMs: 45 * MIN },
  restored: { next: "failed", onFail: "failed_hard", needsDb: true, dark: true, deadlineMs: 10 * MIN },
  reverting: { next: "failed", onFail: "failed_hard", needsDb: true, dark: true, deadlineMs: 10 * MIN },
};
/** The recorded phase's row; a settled failure has none. */
export const phaseRow = (p: Phase): Row | undefined => (p === "failed" || p === "failed_forward" || p === "failed_hard" ? undefined : PHASES[p]);

/** The state after the current phase's step returned `r`. */
export function next(s: UpdaterState, r: StepResult): UpdaterState {
  // A failed finish (its alert could not be recorded) stays unsettled for the next start to finish.
  if (s.phase === "good") return r.ok ? { ...s, settled: true, ...(r.routeHop !== undefined ? { routeHop: r.routeHop } : {}) } : s;
  if (s.phase === "failed" || s.phase === "failed_forward" || s.phase === "failed_hard") return s;
  // The drain never fails the update: the kernel it paused is stopped next, whatever the probe said.
  if (s.phase === "draining") return { ...s, phase: "stopped" };
  if (!r.ok) {
    // A force run's kernel opened from its existing reopen row as soon as it started: there is nothing to roll back to.
    const to = s.force && (s.phase === "started" || s.phase === "prepared") ? "failed" : (PHASES[s.phase].onFail ?? "failed");
    const at = r.as ?? s.phase;
    const why = s.why ? `${s.why}; then ${at} failed: ${r.why}` : `${at}: ${r.why}`;
    const cause = s.cause ?? r.cause;
    const stopped = { ...(r.appsStopped ? { appsStopped: true } : {}), ...(cause ? { cause } : {}) };
    return to === "rollback" || to === "reverting" ? { ...s, phase: to, why, ...stopped } : { ...s, phase: to, why, last: at, ...stopped };
  }
  if (s.phase === "verified" && r.restart) return { ...s, replaced: true };
  if (s.phase === "preflight") return { ...s, phase: "pulled", dumpDue: r.dumpDue === true, coreDue: r.dumpDue === true };
  // Module migrations are known only once the target image is here: they make the dump due too. A running release drains first,
  // while the board still serves; a fresh install has no kernel to drain.
  if (s.phase === "pulled") return { ...s, phase: s.from ? "draining" : "stopped", dumpDue: s.dumpDue || r.dumpDue === true };
  if (s.phase === "stopped") return { ...s, phase: s.dumpDue ? "dumped" : "migrated" };
  if (s.phase === "dumped") return { ...s, phase: "migrated", dumped: true };
  const to = PHASES[s.phase].next;
  if (to === "good") return { ...s, phase: "good", settled: false };
  if (to === "failed") return { ...s, phase: "failed", why: s.why ?? "the update failed", last: s.phase };
  return { ...s, phase: to };
}

/** Each recorded phase's seconds (to the next recorded start, the last to `end`), plus `total` and, once it reopened, `dark`:
 * stopped to the first `/ready`. Read by `/status` and the CLI; the durable replacement of legacy's `apply timing:` lines. */
export function phaseSeconds(s: UpdaterState, end: string): Record<string, number> {
  const at = Object.entries(s.phases ?? {}).map(([p, t]) => [p, Date.parse(t)] as const).sort((a, b) => a[1] - b[1]);
  const out: Record<string, number> = {};
  const stop = Date.parse(end);
  at.forEach(([p, t], i) => {
    out[p] = Math.max(0, Math.round(((at[i + 1]?.[1] ?? stop) - t) / 1000));
  });
  const first = at[0]?.[1];
  if (first !== undefined) out.total = Math.max(0, Math.round((stop - first) / 1000));
  const stopped = s.phases?.stopped, good = s.phases?.good;
  if (stopped && good) out.dark = Math.max(0, Math.round((Date.parse(good) - Date.parse(stopped)) / 1000));
  return out;
}

/** Seconds from the board's last answer before the update to its first after (`board`), to the new kernel's first claimed work
 * (`work`) and to the stopped apps answering again (`apps`), to the tenth; one not seen is left out. */
export function interruption(s: UpdaterState): Record<string, number> {
  const m = s.marks ?? {};
  const from = m.board_last ? Date.parse(m.board_last) : Number.NaN;
  const out: Record<string, number> = {};
  for (const [k, at] of [["board", m.board_back], ["work", m.work], ["apps", m.apps]] as const) {
    if (at && !Number.isNaN(from)) out[k] = Math.max(0, Math.round((Date.parse(at) - from) / 100) / 10);
  }
  return out;
}

/** The last run as `/status` and the CLI show it: each phase's seconds, what a person saw, and each container's stop. */
export const lastRun = (s: UpdaterState | null) => (s ? { phases: phaseSeconds(s, s.at), interruption: interruption(s), stops: s.stops ?? [] } : { phases: {}, interruption: {}, stops: [] });

/** The phase to run after a restart (a reboot or a kill), from the recorded phase only. `installed` matters only at `migrated`,
 * read once the migrator has ended. */
export function resumeAction(s: UpdaterState, installed: number): Phase {
  switch (s.phase) {
    // Nothing was migrated yet: the stop and the dump are run again (both are idempotent; the dump replaces only a whole one), so a
    // database that was not up yet or a killed updater retries forward. A dump that then fails reverts as it always did.
    case "stopped":
    case "dumped":
      return s.phase;
    // The migration is one transaction: every file applied, or none. `installed` is read only once the migrator has ended
    // (resume waits for it), so none applied means it never committed (a kill, a reboot): it runs again, forward, and a migrator
    // that then fails reverts as it always did. With none due the schema proves nothing, so the migrator (a no-op that still
    // checks the applied files) runs again too.
    case "migrated":
      return s.coreDue === true && installed === s.to.schema ? "started" : "migrated";
    // Recover forward: open again and wait for /ready before the route is judged (the kernel may still be starting).
    case "good":
      return "reopening";
    default:
      return s.phase;
  }
}

/** The release to take: the newest promoted one newer than the running release whose `min_from` the host has reached. A
 * `manual` release is returned for status only: the installer rerun performs it. */
export function chooseRelease(promoted: CoreManifest[], running: { release: string }): CoreManifest | { manual: CoreManifest } | null {
  const reachable = promoted
    .filter((m) => compareCore(m.release, running.release) > 0 && (m.min_from === null || compareCore(running.release, m.min_from) >= 0))
    .sort((a, b) => compareCore(b.release, a.release));
  const pick = reachable[0];
  if (!pick) return null;
  return pick.upgrade === "manual" ? { manual: pick } : pick;
}

/** A dump is due when the target's ledger differs from the database's: a migration it has not applied, or a squash that rewrites
 * the ledger to fewer rows (a module's migration too, found after the pull). */
export const dumpDue = (target: CoreManifest, installed: number): boolean => target.schema !== installed;

export type Sizes = { free: number; total: number; missingImages: number; dbBytes: number; dumpDue: boolean };

export function preflight(z: Sizes): { ok: true } | { ok: false; why: string } {
  const reserve = reserveBytes(z.total);
  const dump = z.dumpDue ? Math.ceil((z.dbBytes * 13) / 10) : 0;
  const need = z.missingImages + dump + reserve;
  if (z.free >= need) return { ok: true };
  return { ok: false, why: `not enough disk: ${z.free} bytes free, ${need} needed (images ${z.missingImages} + dump ${dump} + reserve ${reserve})` };
}

/** Hours of the owner's day, from inclusive to exclusive. */
export type Hours = { from: number; to: number };
/** The update night: from 02:00 up to 05:00. */
export const NIGHT: Hours = { from: 2, to: 5 };

/** Whether `now` falls in `h` on a clock set to `tz` (an unknown zone reads as UTC). One reader for the update night and the reboot window. */
export function inHours(now: Date | number, tz: string, h: Hours): boolean {
  let hour: number;
  try {
    hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: tz || "UTC" }).format(now));
  } catch {
    hour = new Date(now).getUTCHours();
  }
  return hour >= h.from && hour < h.to;
}

/** How long after a kernel-filed run settled good the next waiting release still continues it: past an older kernel's hourly
 * check and the review's budget, short enough that a release published hours later waits for its night. */
const CHAIN_MS = 2 * 3_600_000;

/** The chain an update opened, `chain.json`: the night's filing, or the owner's Update now (never a Retry, which names one release),
 * bound to the run it was written for (`release` and its reviewed manifest). */
export const Chain = z.object({ by: z.enum(["night", "owner"]), release: z.string(), manifest_sha256: z.string() });
export type Chain = z.infer<typeof Chain>;

/** The chain still open after the last run: `c` was written for that very run (an earlier one's success never stands for a
 * request whose run did not start), which the kernel filed and which settled good within `CHAIN_MS` of `now`. The
 * next waiting release continues it whatever the hour, so a host several releases behind reaches the newest in one night or one
 * Update now. A failed hop, a hop the kernel did not file (a refusal: the lapse), or a check that finds nothing waiting (the record
 * is cleared) ends it; chain.json and state.json carry it across the restarts each hop causes. */
export function chainOf(c: Chain | null, s: UpdaterState | null, now: Date): Chain["by"] | null {
  if (!c || s?.phase !== "good" || !s.settled || s.origin !== "kernel" || s.force) return null;
  if (s.to.release !== c.release || s.manifestSha256 !== c.manifest_sha256) return null;
  return now.getTime() - Date.parse(s.at) <= CHAIN_MS ? c.by : null;
}

/** Whether the updater files an update now (`/status.night`), and why not: the owner's auto-update and timezone as last pushed, the
 * window (or, when this host slept through a whole one, the first time nothing runs: `missed`, night.ts), the waiting release's
 * own failure here, and the chain the last run left open (`chainOf`). `owner`: the next hop is the
 * owner's Update now, which auto-update does not gate. The kernel's review and refusals come after; Update now never asks this. */
// `off`: automatic updates are off. `retry_requires_owner`: the waiting release failed here and the night will not file it again, whatever the hour (only Update now).
type Night = { due: boolean; why: string; window: Hours; timezone: string; owner: boolean; retry_requires_owner?: true; off?: true };
export function night(o: { auto: boolean; timezone: string; now: Date; available: string | null; failed: string | null; retry: { release: string; attempts: number; after: string } | null; chain: "night" | "owner" | null; missed?: "idle" | "busy" | null }): Night {
  const a = o.available;
  const spent = o.auto && a !== null && o.failed === a && (o.retry?.release !== a || o.retry.attempts >= NIGHT_RETRIES);
  const out = (due: boolean, why: string, owner = false): Night => ({ due, why, window: NIGHT, timezone: o.timezone, owner, ...(spent && !due ? { retry_requires_owner: true as const } : {}), ...(o.auto ? {} : { off: true as const }) });
  if (o.chain === "owner") return out(true, "continuing the owner's Update now to the newest release", true);
  if (!o.auto) return out(false, "automatic updates are off");
  const open = o.chain === "night" || inHours(o.now, o.timezone, NIGHT);
  if (!open && !o.missed) return out(false, "waiting for the night window");
  if (!open && o.missed === "busy") return out(false, "this host was asleep for the night window: waiting until nothing runs");
  // Only a release that failed before anything was switched is re-filed, once its backoff has passed and under the cap; any other
  // failure, and one past the cap, waits for Update now.
  if (a && o.failed === a) {
    if (o.retry?.release !== a) return out(false, `${a} waits for Update now: its last attempt here failed`);
    if (o.retry.attempts >= NIGHT_RETRIES) return out(false, `${a} failed before anything was switched ${o.retry.attempts} times: waiting for Update now`);
    if (!retryDue(o.retry, o.now)) return out(false, "waiting for the retry backoff");
  }
  return out(true, o.chain === "night" ? "continuing the night's updates to the newest release" : open ? "the night window is open" : "this host was asleep for the night window, and nothing runs now");
}

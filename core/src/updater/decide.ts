// The updater's pure decisions: the release manifest and state-file shapes, the upgrade reducer, resume, the release choice,
// the dump rule, preflight and the night window. The shell (run.ts) records the state, calls the Host and feeds results back.
import { z } from "zod";
import { isMap, reserveBytes } from "../kinds/index.ts";

// The new-core release line's names and manifest rules, as aidenhq-distro's .github/core/names.ts and manifest.ts define them.
export const CORE_NAME = /^core-\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)?$/;
/** A dev build: a product main commit the owner built on this host (`update --build`, dev-build.ts). Its manifest never leaves the
 * host, so it is only ever an installed release, never a published one. */
export const DEV_NAME = /^dev-[0-9a-f]{12}$/;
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
// cloudflared is allowed but no longer required: the cloudflare mode is retired, so a release may drop its pin (the updater refuses
// that release while the host still runs the tunnel: `tunnelHold`).
const UPSTREAM_PINS = Object.keys(UPSTREAM).filter((k) => k !== "cloudflared");
/** The manifest format this updater reads. A higher one is read by a newer updater: self-update first. */
export const FORMAT = 1;

/** Order of two core names, part by part as numbers (core-2026.12.20 < core-2026.12.20.1 < core-2026.12.21). */
export function compareCore(a: string, b: string): number {
  const [x, y] = [a, b].map((s) => s.replace(/^core-/, "").split(".").map(Number));
  for (let i = 0; i < 4; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The updater binary per architecture; every format keeps this field's shape, so an old updater can always self-update. */
export const UpdaterDigests = z.strictObject({ "linux-amd64": z.string().regex(DIGEST), "linux-arm64": z.string().regex(DIGEST) });

export const CoreManifest = z
  .object({
    release: z.string().refine((r) => CORE_NAME.test(r) || isDev(r), "release is not core-<YYYY.M.D[.N]> or dev-<sha12>"),
    format: z.literal(FORMAT),
    kernel: z.string().regex(SHA40, "kernel is not a full 40-hex product sha"),
    images: z.record(z.string(), z.string().regex(REF, "an image is not a name@sha256:<digest> reference")),
    foreign: z.record(z.string(), z.unknown()),
    updater: UpdaterDigests,
    /** How many migrations the release packages (applied out of number order, so a count rather than the highest id). */
    schema: z.number().int().nonnegative(),
    min_from: z.string().regex(CORE_NAME).nullable(),
    /** The legacy product sha this release's importer reads (release-core's `legacy_sha`): only such a release carries a legacy install's cutover. */
    legacy: z.string().regex(SHA40, "legacy is not a full 40-hex product sha").optional(),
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
    for (const k of UPSTREAM_PINS) if (!m.images[k]) bad(`images.${k} (a pinned upstream digest) is missing`);
    if (isDev(m.release)) {
      if (m.release !== `dev-${m.kernel.slice(0, 12)}`) bad("a dev build is named dev-<the first 12 of its kernel sha>");
      if (!m.base || m.min_from !== null) bad("a dev build names its base release and no min_from");
    } else if (m.base !== undefined) bad("only a dev build names a base release");
    if (m.min_from !== null && !isDev(m.release) && compareCore(m.min_from, m.release) >= 0) bad("min_from must be a core release strictly earlier than this one");
  });
export type CoreManifest = z.infer<typeof CoreManifest>;

/** Whether a release (its manifest's `images`, parsed or not) still ships the cloudflared image. */
export const shipsTunnel = (images: unknown): boolean => isMap(images) && typeof images.cloudflared === "string";
/** Why a release without cloudflared is refused on a host whose exposure is (or is being switched to or from) cloudflare. */
export const TUNNEL_HOLD = "this host still serves the board through a Cloudflare tunnel, and this release no longer carries it: switch the exposure to tailscale or public first (the Board access setting, or `aidenhq-updater install --exposure tailscale`), then update";

/** The first image a release names outside the official namespace that is not its key's pinned upstream repository. */
export function untrustedImage(m: CoreManifest): string | null {
  for (const [k, v] of Object.entries(m.images)) if (!v.startsWith(OFFICIAL_IMAGES) && !UPSTREAM[k]?.some((u) => v.startsWith(u))) return `images.${k}`;
  return null;
}

// A recorded phase means its step is in progress: run.ts writes the state before it calls the Host for that step.
const InFlight = z.enum(["verified", "preflight", "pulled", "draining", "stopped", "dumped", "migrated", "started", "prepared", "reopening", "rollback", "restored", "reverting"]);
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
  /** The start was the night's own filing. The owner's Update now (`false`) never counts toward the retry cap. Absent from a
   * state an older updater wrote: then `origin` decides (only a kernel start could be the night's). */
  nightly: z.boolean().optional(),
  dumpDue: z.boolean(),
  /** Core migrations are due (preflight): the only case where the schema proves a migration ran. `dumpDue` also covers a module's
   * migration. Absent from a state an older updater wrote, where `dumpDue` meant exactly this. */
  coreDue: z.boolean().optional(),
  dumped: z.boolean(),
  /** The updater replaced its own binary for this run (a second mismatch is a failure, never a loop). */
  replaced: z.boolean(),
  why: z.string().nullable(),
  at: z.string(),
  /** When each phase of this attempt started (ISO), first entry only: a resumed phase keeps its start. `good` is the first
   * `/ready` after reopen, so `good - stopped` is the time the board was dark. Absent from a state an older updater wrote. */
  phases: z.record(z.string(), z.string()).optional(),
  /** The hop the route check after `good` failed on (the exposure is left as configured); null once it verified. */
  routeHop: z.string().nullable().optional(),
});
export const UpdaterState = z.discriminatedUnion("phase", [
  Run.extend({ phase: InFlight }),
  Run.extend({ phase: z.literal("good"), settled: z.boolean() }),
  // `last`: the step whose failure settled the run, which repair runs again.
  Run.extend({ phase: Failure, why: z.string(), last: InFlight }),
]);
export type UpdaterState = z.infer<typeof UpdaterState>;

/** `as`: the failure belongs to an earlier check, run late (the pull's dump-space check is preflight's): never a pull failure. */
export type StepResult = { ok: true; dumpDue?: boolean; restart?: boolean; routeHop?: string | null } | { ok: false; why: string; as?: "preflight" };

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

/** How many nights a release refused only at the image pull is tried again before it waits for Update now. */
export const NIGHT_RETRIES = 3;
/** A retry waits this long after the failure it follows: past the same night's 05:00 close, so it lands in a later night. */
export const RETRY_BACKOFF_MS = 18 * 3_600_000;

/** Whether this state is the night's own filing: an older state without the field is the night's only if the kernel started it. */
export const nightFiling = (s: Pick<UpdaterState, "origin" | "nightly">): boolean => s.nightly ?? s.origin === "kernel";

/** The run failed at the image pull, before `stop`: nothing was stopped, dumped, migrated or switched, so trying it again is safe. */
export const pullOnlyFailure = (s: UpdaterState): boolean => s.phase === "failed" && s.last === "pulled";

/** The durable retry record, `retries.json`: per release, the nightly retries used and when the next one is due. `attempts` counts
 * retries, not the initial failed pull, so the first failure records 0 and `NIGHT_RETRIES` more are allowed. */
export const Retries = z.record(z.string(), z.object({ attempts: z.number().int().min(0).max(NIGHT_RETRIES), at: z.string(), after: z.string() }));
export type Retries = z.infer<typeof Retries>;
export type Retry = Retries[string];

/** Whether `r`'s backoff has passed: the night may try it again from `after` on. */
export const retryDue = (r: Pick<Retry, "after">, now: Date): boolean => now.getTime() >= Date.parse(r.after);

const FORWARD = { verified: "preflight", preflight: "pulled", pulled: "stopped", dumped: "migrated", migrated: "started", started: "prepared", prepared: "reopening", reopening: "good", rollback: "restored", restored: "failed", reverting: "failed" } as const;
const ON_FAIL = { verified: "failed", preflight: "failed", pulled: "failed", stopped: "reverting", dumped: "reverting", migrated: "reverting", started: "rollback", prepared: "rollback", reopening: "failed_forward", rollback: "failed_hard", restored: "failed_hard", reverting: "failed_hard" } as const;

/** The state after the current phase's step returned `r`. */
export function next(s: UpdaterState, r: StepResult): UpdaterState {
  // A failed finish (its alert could not be recorded) stays unsettled for the next start to finish.
  if (s.phase === "good") return r.ok ? { ...s, settled: true, ...(r.routeHop !== undefined ? { routeHop: r.routeHop } : {}) } : s;
  if (s.phase === "failed" || s.phase === "failed_forward" || s.phase === "failed_hard") return s;
  // The drain never fails the update: the kernel it paused is stopped next, whatever the probe said.
  if (s.phase === "draining") return { ...s, phase: "stopped" };
  if (!r.ok) {
    // A force run's kernel opened from its existing reopen row as soon as it started: there is nothing to roll back to.
    const to = s.force && (s.phase === "started" || s.phase === "prepared") ? "failed" : ON_FAIL[s.phase];
    const at = r.as ?? s.phase;
    const why = s.why ? `${s.why}; then ${at} failed: ${r.why}` : `${at}: ${r.why}`;
    return to === "rollback" || to === "reverting" ? { ...s, phase: to, why } : { ...s, phase: to, why, last: at };
  }
  if (s.phase === "verified" && r.restart) return { ...s, replaced: true };
  if (s.phase === "preflight") return { ...s, phase: "pulled", dumpDue: r.dumpDue === true, coreDue: r.dumpDue === true };
  // Module migrations are known only once the target image is here: they make the dump due too. A running release drains first,
  // while the board still serves; a fresh install has no kernel to drain.
  if (s.phase === "pulled") return { ...s, phase: s.from ? "draining" : "stopped", dumpDue: s.dumpDue || r.dumpDue === true };
  if (s.phase === "stopped") return { ...s, phase: s.dumpDue ? "dumped" : "migrated" };
  if (s.phase === "dumped") return { ...s, phase: "migrated", dumped: true };
  const to = FORWARD[s.phase];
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
      return coreDue(s) && installed === s.to.schema ? "started" : "migrated";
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

/** Core migrations were due for this run, so the installed schema says whether the migrator applied them. */
export const coreDue = (s: UpdaterState): boolean => s.coreDue ?? s.dumpDue;

/** A dump is due when the target packages a migration the database has not applied (a module's too, found after the pull). */
export const dumpDue = (target: CoreManifest, installed: number): boolean => target.schema > installed;

export type Sizes = { free: number; total: number; missingImages: number; dbBytes: number; dumpDue: boolean };

export function preflight(z: Sizes): { ok: true } | { ok: false; why: string } {
  const reserve = reserveBytes(z.total);
  const dump = z.dumpDue ? Math.ceil((z.dbBytes * 13) / 10) : 0;
  const need = z.missingImages + dump + reserve;
  if (z.free >= need) return { ok: true };
  return { ok: false, why: `not enough disk: ${z.free} bytes free, ${need} needed (images ${z.missingImages} + dump ${dump} + reserve ${reserve})` };
}

/** The update night, in hours of the owner's day: from 02:00 up to 05:00. */
export const NIGHT_WINDOW = { from: 2, to: 5 } as const;

/** Whether `now` is in the update night, 02:00-05:00 in `tz` (an unknown zone reads as UTC). */
export function inNightWindow(now: Date, tz: string): boolean {
  let hour: number;
  try {
    hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: tz || "UTC" }).format(now));
  } catch {
    hour = now.getUTCHours();
  }
  return hour >= NIGHT_WINDOW.from && hour < NIGHT_WINDOW.to;
}

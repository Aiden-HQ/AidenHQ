// `aidenhq-updater cutover` (plan p8 Task 9): moves a legacy install onto the new core as a resumable state machine with one commit
// point, the same rule as an upgrade. Before `reopening` every failure restarts legacy as it was; from `reopening` on it only
// recovers forward. Every phase is written to cutover.json before its step runs. The caller holds the updater lock.
import { existsSync, readFileSync, realpathSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { type CoreManifest } from "./decide.ts";
import { Paths } from "./compose.ts";
import { type CutoverResult, type CutoverState, checkedProblems, cutoverResume, cutoverSettled, cutoverStep } from "./decide-cutover.ts";
import { type LegacyHost, type LegacyRecord, legacyHost } from "./legacy-host.ts";
import { Refused, fetchPublished, github, verifyManifest } from "./manifest.ts";
import { type CutoverStore, type StateStore, STATE_DIR, cutoverStore } from "./state.ts";

/**
 * The new core as the cutover drives it. Until `reopening` nothing here may change a legacy unit, legacy's vault view or a
 * legacy container: the two installs share the compose project name, so before reopen only the `postgres` and `kernel`
 * services are ever named, never a bare `up`, `stop` or `down`.
 */
export interface CoreSide {
  disk(): Promise<{ free: number; total: number }>;
  /** New-core data is on this host (an install's state.json, or a database a layout started). */
  installed(): Promise<boolean>;
  /** The new vault's file, or null. */
  vaultRead(name: string): Promise<string | null>;
  /** Written in place, 0600. */
  vaultWrite(name: string, text: string): Promise<void>;
  /** Phase 7's install steps up to the release, without Caddy and without a published port: host packages, directories, the
   * vault, env files, images, Postgres up and `migrate`. The kernel is not started. `mark` is written durably to the core's
   * data directory before anything that makes `installed()` true, so an interrupted layout is still recognisably this verb's. */
  layout(release: CoreManifest, mark: string): Promise<void>;
  /** The mark the layout that made this host's core data wrote, or null. */
  layoutMark(): Promise<string | null>;
  /** The kernel started held (it opens only at `open`). */
  startHeld(release: CoreManifest): Promise<void>;
  /** `aidenhq <args>` on the release image beside the held kernel, with legacy's checkout and vault mounted read-only and its
   * warehouse reachable, named by `AIDENHQ_LEGACY_WAREHOUSE_URL` in the environment (never argv: it carries a password); its
   * output, or a throw naming the verb. */
  kernel(args: string[]): Promise<string>;
  /** Paperclip's dump restored into the scratch schema `cutover_pc` (replaced whole, so a repeat converges). */
  restorePaperclip(file: string): Promise<void>;
  /** The held kernel passed its gate (`aidenhq prepared`). */
  prepared(timeoutMs: number): Promise<void>;
  /** Every new-core container stopped; data kept for diagnosis. */
  stop(): Promise<void>;
  /** Before a retry: the previous attempt's containers and database removed. */
  discard(): Promise<void>;
  /** The whole release up (Caddy and the route rendered), as an upgrade's `up`. */
  route(release: CoreManifest): Promise<void>;
  open(release: string): Promise<void>;
  ready(timeoutMs: number): Promise<void>;
  verifyRoute(): Promise<{ ok: true } | { ok: false; hop: string }>;
  /** The updater records `release` as the running one (later upgrades need its `from`) and its service starts. */
  adopt(release: CoreManifest, manifestSha256: string): Promise<void>;
  /** Where the cutover writes Paperclip's dump. */
  readonly dumps: string;
}

export type CutoverDeps = {
  legacy: LegacyHost;
  core: CoreSide;
  store: CutoverStore;
  alerts: Pick<StateStore, "alert">;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
  say?(line: string): void;
};
export type CutoverOpts = { release: CoreManifest; manifestSha256: string; owner?: string; rollback?: boolean };

const GATE_MS = 180_000;
/** How long the drain waits for running legacy jobs before they are ended (plan: "wait for running jobs ≤ 20 min"). */
export const DRAIN_MS = 20 * 60_000;
const DRAIN_POLL_MS = 15_000;
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

function importArgs(s: CutoverState, stage: "pre" | "final" | "tail"): string[] {
  return ["import", "--from", s.legacyRoot, "--stage", stage, "--pc-schema", "cutover_pc", ...(s.owner ? ["--owner", s.owner] : [])];
}
const recOf = (s: CutoverState): LegacyRecord => s.legacy ?? { units: [], containers: [] };
// The release's own Postgres image runs psql and pg_dump against legacy's databases.
const pgImage = (s: CutoverState) => s.to.images.postgres ?? "";
/** The file in the core's data directory that names the cutover attempt that laid it out. */
const LAYOUT_MARK = "cutover-layout";

type FactsDeps = { legacy: LegacyHost; core: Pick<CoreSide, "disk" | "installed" | "layoutMark"> };
/** The core on this host is this verb's: its vault names the attempt (`coreLeft`) that laid it out. */
const ours = async (core: Pick<CoreSide, "layoutMark">, ids: (string | null)[]) => {
  const mark = await core.layoutMark();
  return mark !== null && ids.includes(mark);
};
async function facts(d: FactsDeps, coreLeft: string | null) {
  const containers = await d.legacy.containers();
  return {
    units: await d.legacy.unitNames(),
    disk: await d.core.disk(),
    sizes: await d.legacy.sizes(),
    coreInstalled: (await d.core.installed()) && !(await ours(d.core, [coreLeft])),
    dataElsewhere: await d.legacy.dataElsewhere(),
    frozen: (await d.legacy.status()).frozen,
    warehouseReadOnly: await d.legacy.warehouseReadOnly(),
    // The held core runs only these two services in the shared project before reopen.
    clashes: containers.filter((c) => c.project === "aidenhq" && (c.service === "postgres" || c.service === "kernel")).map((c) => c.service),
    containers,
  };
}

async function step(d: CutoverDeps, s: CutoverState): Promise<CutoverResult> {
  const { legacy, core } = d;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now ?? (() => new Date());
  try {
    switch (s.phase) {
      case "checked": {
        await legacy.lockApply();
        const f = await facts(d, s.coreLeft);
        const problems = checkedProblems(f);
        if (problems.length) return { ok: false, why: problems.join("; ") };
        // The importer's own verdict, read-only: the legacy release it supports and exactly one owner.
        await core.kernel(["import", "--from", s.legacyRoot, "--check", ...(s.owner ? ["--owner", s.owner] : [])]);
        return { ok: true, legacy: { units: await legacy.units(), containers: f.containers } };
      }
      case "installed": {
        // Only a core this verb laid out (its vault names the attempt) is dropped: an earlier attempt's, or this one's, resumed.
        if (await core.installed()) {
          if (!(await ours(core, [s.coreLeft, s.attempt]))) return { ok: false, why: "the new-core data on this host was not laid out by this cutover: it is left as it is" };
          await core.discard();
        }
        await core.layout(s.to, s.attempt);
        // Board auth's key, before the kernel's first start (it signs cookies and decrypts the imported TOTP secrets).
        const secret = await legacy.authSecret();
        const have = await core.vaultRead("auth_secret");
        if (have === null) await core.vaultWrite("auth_secret", secret);
        else if (have !== secret) return { ok: false, why: "the new vault already holds a different auth_secret than legacy's auth.secret", marked: true };
        await core.startHeld(s.to);
        break;
      }
      case "precopied":
        await core.kernel(importArgs(s, "pre"));
        break;
      case "frozen": {
        await legacy.freeze(true);
        // Running jobs may finish and claimed writes settle while their executors still run; jobs still running at the bound are
        // ended once the legacy kernel is stopped (ingress_stopped), so their rows stay `running` and the tail imports each as
        // interrupted. A write still claimed imports as unknown and is never sent again.
        const until = now().getTime() + DRAIN_MS;
        for (;;) {
          const st = await legacy.status();
          if ((st.running_jobs === 0 && st.claimed_records === 0) || now().getTime() >= until) break;
          await sleep(DRAIN_POLL_MS);
        }
        await legacy.stopWriters();
        const interrupted = await legacy.runningJobs();
        const file = join(core.dumps, "cutover-paperclip.dump");
        await legacy.quiescePaperclip(recOf(s), pgImage(s));
        await legacy.dumpPaperclip(recOf(s), pgImage(s), file);
        await core.restorePaperclip(file);
        await legacy.stopPaperclip(recOf(s));
        return { ok: true, interrupted };
      }
      case "imported":
        await core.kernel(importArgs(s, "final"));
        break;
      case "ingress_stopped": {
        await legacy.stopAllButWarehouse(recOf(s));
        const killed = await legacy.killJobs();
        await legacy.quiesceWarehouse(recOf(s));
        await core.kernel([...importArgs(s, "tail"), "--legacy-vault", await legacy.vaultDir()]);
        return { ok: true, interrupted: [...new Set([...s.interrupted, ...killed])].sort() };
      }
      case "verified":
        // `aidenhq verify` exits 0 only when every check passes; it runs while the warehouse still answers and before `open`.
        await core.kernel(["verify", "--from", s.legacyRoot, "--pc-schema", "cutover_pc"]);
        await core.prepared(GATE_MS);
        break;
      case "reopening":
        await legacy.disable(recOf(s));
        await core.kernel(["accounts", "--live"]);
        await core.route(s.to);
        // A lost reply from open may still have written the row: /ready decides.
        await core.open(s.to.release).catch(() => undefined);
        await core.ready(GATE_MS);
        break;
      case "good":
        await core.adopt(s.to, s.manifestSha256);
        await legacy.delete(recOf(s));
        await finish(d, s);
        break;
      case "rolled_back": {
        // Only what this attempt may have changed is undone: a reset needs the database up, which an untouched one need not be.
        const late = s.last === "ingress_stopped" || s.last === "verified";
        const paperclip = late || s.last === "frozen" || s.last === "imported";
        // Legacy restarts only once the new core is stopped: never two writers on one warehouse or one ingress account.
        await core.stop();
        const undo: [string, () => Promise<unknown>][] = [];
        if (late) undo.push(["resetting the warehouse", () => legacy.resetWarehouse(recOf(s))]);
        if (paperclip) undo.push(["resetting Paperclip", () => legacy.resetPaperclip(recOf(s), pgImage(s))]);
        undo.push(["lifting the freeze", () => legacy.freeze(false)], ["restarting legacy", () => legacy.restore(recOf(s))]);
        // Every step from here runs even when one before it failed: one failure never leaves legacy frozen or stopped.
        const failed: string[] = [];
        for (const [what, run] of undo) await run().catch((e: unknown) => void failed.push(`${what}: ${why(e)}`));
        if (failed.length) return { ok: false, why: failed.join("; ") };
        break;
      }
    }
    return { ok: true };
  } catch (e) {
    // A layout that got as far as its mark left a core this attempt owns, whatever failed after it.
    const marked = s.phase === "installed" && (await core.layoutMark().catch(() => null)) === s.attempt;
    return { ok: false, why: why(e), ...(marked ? { marked } : {}) };
  }
}

const said = (s: CutoverState, what: string) => `cutover:${s.attempt}:${what}`;

// After the commit point nothing rolls back: a failed check is told once and fixed forward.
async function finish(d: CutoverDeps, s: CutoverState) {
  const route = await d.core.verifyRoute().catch((e: unknown) => ({ ok: false as const, hop: why(e) }));
  if (!route.ok) await d.alerts.alert(said(s, "route"), `AidenHQ runs on ${s.to.release}, but its route failed (${route.hop}): run the installer again to repair access.`);
  // Each connection's live sign-in check: a failure marks it needs_connect and is told once by the kernel.
  await d.core.kernel(["signin-check"]).catch((e: unknown) => d.alerts.alert(said(s, "signin"), `A connection could not be checked after the cutover: ${why(e)}`));
  await d.core.kernel(["import", "--report", "--post"]);
}

function tell(d: CutoverDeps, s: CutoverState) {
  if (s.phase === "good") return d.alerts.alert(said(s, "good"), `AidenHQ moved to the new core (${s.to.release}). Sign in once with your password and authenticator.`);
  if (s.phase === "rolled_back") return d.alerts.alert(said(s, "rolled_back"), `The cutover stopped and legacy runs again as before (${s.why ?? "no reason recorded"}).`);
  if (s.phase === "failed") return d.alerts.alert(said(s, "failed"), `The cutover did not start: ${s.why ?? "no reason recorded"}. Nothing changed.`);
  if (s.phase === "failed_forward") return d.alerts.alert(said(s, "failed_forward"), `The new core (${s.to.release}) did not become ready after the cutover (${s.why}). It stays: the fix goes forward.`);
  if (s.phase === "failed_hard") return d.alerts.alert(said(s, "failed_hard"), `The cutover failed and legacy could not be restarted (${s.why}). Follow the runbook: reset the warehouse's read-only default first.`);
  return Promise.resolve();
}

async function drive(d: CutoverDeps, from: CutoverState): Promise<CutoverState> {
  const now = d.now ?? (() => new Date());
  let s = from;
  for (;;) {
    s = { ...s, at: now().toISOString() };
    await d.store.write(s);
    if (cutoverSettled(s)) {
      await tell(d, s);
      return s;
    }
    d.say?.(`cutover: ${s.phase}`);
    const r = await step(d, s);
    // A finish that failed stays unsettled for the next run, never retried in a loop.
    if (s.phase === "good" && !r.ok) throw new Error(`finishing the cutover failed: ${r.why}`);
    s = cutoverStep(s, r);
  }
}

/**
 * Starts a cutover, resumes one (a crash, a reboot: the same command again), or rolls one back (`rollback`).
 */
export async function cutover(d: CutoverDeps, root: string, o: CutoverOpts): Promise<CutoverState> {
  const cur = await d.store.read();
  if (cur && cur.legacyRoot !== root) throw new Refused(`a cutover of ${cur.legacyRoot} is recorded: finish or roll it back first`);
  if (cur) {
    // A new attempt after a settled rollback or a refusal at checked; anything else resumes.
    const fresh = (cur.phase === "rolled_back" && cur.settled) || cur.phase === "failed";
    if (!(fresh && !o.rollback)) {
      const r = cutoverResume(cur, { rollback: o.rollback === true });
      if ("refused" in r) throw new Refused(r.refused);
      if ("done" in r) return (await tell(d, r.done), r.done);
      // Legacy's apply lock dies with the process that held it: a resumed run takes it again before it acts.
      if (r.run.phase !== "checked") await d.legacy.lockApply();
      return drive(d, r.run);
    }
  } else if (o.rollback) throw new Refused("no cutover is recorded: there is nothing to roll back");
  const now = d.now ?? (() => new Date());
  const start: CutoverState = {
    phase: "checked", legacyRoot: root, owner: o.owner ?? null, to: o.release, manifestSha256: o.manifestSha256, attempt: now().toISOString(),
    legacy: null, interrupted: [], coreLeft: cur?.coreLeft ?? null, settled: false, last: null, why: null, at: "",
  };
  return drive(d, start);
}

/** What `checked` would find, read only: no lock, no image, no write. Returns the reasons it would stop (none: it would go on). */
export async function cutoverDryRun(d: FactsDeps & { store: CutoverStore; say(line: string): void }, root: string, release: CoreManifest): Promise<string[]> {
  const cur = await d.store.read();
  const problems = checkedProblems(await facts(d, cur?.coreLeft ?? null));
  d.say(cur ? `dry run: a cutover of ${cur.legacyRoot} is recorded at ${cur.phase}` : `dry run: would cut ${root} over to ${release.release}`);
  d.say(problems.length ? `dry run: checked would stop: ${problems.join("; ")}` : "dry run: the host checks pass; the importer checks the legacy release and the owner at checked");
  return problems;
}

/**
 * The root verb. The release is named (core releases are not `latest` until our instance has soaked) and verified like any
 * explicit update. Only `--dry-run` runs in this build: the new-core side (phase 7's install steps, held) is wired when that
 * lands, and until then a real run refuses before it touches anything.
 */
export async function cutoverCli(o: { root: string; release: string; owner?: string; rollback: boolean; dryRun: boolean }): Promise<number> {
  const say = (line: string) => console.log(line);
  try {
    const root = realpathSync(o.root);
    const source = github();
    const published = await fetchPublished(source, o.release);
    const m = await verifyManifest(published.raw, { source, assetSha256: published.sha256, runningKernel: null, explicit: true, origin: "cli", review: null });
    if ("needsSelfUpdate" in m) throw new Refused(`${o.release} needs a newer updater: run the installer for it first`);
    const core = {
      disk: async () => {
        const f = statfsSync(existsSync(Paths.data) ? Paths.data : "/var/lib");
        return { free: f.bavail * f.bsize, total: f.blocks * f.bsize };
      },
      // Any new-core data on the host counts, not only a finished install's state.json.
      installed: async () => existsSync(join(STATE_DIR, "state.json")) || existsSync(join(Paths.data, "postgres")),
      layoutMark: async () => (existsSync(join(Paths.data, LAYOUT_MARK)) ? readFileSync(join(Paths.data, LAYOUT_MARK), "utf8").trim() : null),
    };
    const store = cutoverStore(STATE_DIR);
    if (o.dryRun) return (await cutoverDryRun({ legacy: legacyHost({ root }), core, store, say }, root, m)).length ? 1 : 0;
    throw new Refused("a real cutover needs the new core's install side (phase 7's install), which is not in this build yet: only --dry-run runs");
  } catch (e) {
    console.error(`cutover: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

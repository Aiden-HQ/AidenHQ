// `aidenhq-updater cutover` (plan p8 Task 9): moves a legacy install onto the new core as a resumable state machine with one commit
// point, the same rule as an upgrade. Before `reopening` every failure restarts legacy as it was; from `reopening` on it only
// recovers forward. Every phase is written to cutover.json before its step runs. The caller holds the updater lock.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CoreManifest } from "./decide.ts";
import { Paths, masterKeyFile } from "./compose.ts";
import { APP_HOST_ENV, LEFT_ENV, Connections, StageOut, type CutoverResult, type CutoverState, checkedProblems, checkpointRefusal, ciRunnerCounts, ciRunnerLines, ciRunnersValue, cutoverResume, cutoverSettled, cutoverStep } from "./decide-cutover.ts";
import { type CoreSide, type CutoverPaths, cutoverCore } from "./cutover-core.ts";
import { adapterLine, adapterPlans } from "./adapters-plan.ts";
import { serviceLine, servicePlans } from "./services-carry.ts";
import { exec, masterKeyNote } from "./host.ts";
import { archKey, replaceBinary } from "./run.ts";
import { hostSetup } from "./setup.ts";
import { seedFiles } from "./seed.ts";
import { startAppsNode } from "./apps-node.ts";
import { carryExposure } from "./kept-addresses.ts";
import { type LegacyHost, type LegacyRecord, hasWarehouse, isWarehouse, legacyHost } from "./legacy-host.ts";
import { Refused, fetchPublished, github, verifyManifest } from "./manifest.ts";
import { type CutoverStore, type StateStore, STATE_DIR, cutoverStore, withLock } from "./state.ts";

export type CutoverDeps = {
  legacy: LegacyHost;
  core: CoreSide;
  store: CutoverStore;
  alerts: Pick<StateStore, "alert">;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
  say?(line: string): void;
};
export type CutoverOpts = { release: CoreManifest; manifestSha256: string; owner?: string; rollback?: boolean; connections?: Connections };

const GATE_MS = 180_000;
/** How long the drain waits for running legacy jobs before they are ended (plan: "wait for running jobs ≤ 20 min"). */
export const DRAIN_MS = 20 * 60_000;
// Once no job runs and no runner is busy, how long a claimed write that reports no live wait may still settle: legacy's bound
// on an executor's answer (kernel writes.ts, 30 s). One claimed past it, with no wait, waits on something that won't come while
// legacy is frozen (an executor that died with the kernel, a fleet op queued behind the apply lock this verb holds).
export const CLAIMED_MS = 30_000;
const DRAIN_POLL_MS = 15_000;
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

const ownerArgs = (s: CutoverState) => (s.owner ? ["--owner", s.owner] : []);
const recOf = (s: CutoverState): LegacyRecord => s.legacy ?? { units: [], containers: [] };
/** `--ci-runners`: legacy's runners per org, from the units `checked` recorded, while legacy's ci module is on (none: the default). */
async function ciArgs(legacy: LegacyHost, s: CutoverState): Promise<string[]> {
  const ci = await legacy.ciFacts();
  const value = ci.enabled ? ciRunnersValue(ciRunnerCounts(recOf(s).units, ci.fleetOrg).counts) : "";
  return value ? ["--ci-runners", value] : [];
}
async function importArgs(legacy: LegacyHost, s: CutoverState, P: CutoverPaths, stage: "pre" | "final" | "tail"): Promise<string[]> {
  return ["import", "--stage", stage, "--from", P.staged, "--pc-schema", "cutover_pc", "--ddl", P.ddl, "--runner-logs", P.logs, "--connections", P.connections, ...ownerArgs(s), ...(await ciArgs(legacy, s))];
}
const NONE = "legacy has no warehouse (no warehouse Postgres container or data): there are no warehouse rows to carry";
// The phases that read legacy's warehouse, or are told there is none (a legacy install whose warehouse app was never deployed).
const WAREHOUSE_PHASES = new Set<CutoverState["phase"]>(["installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"]);
/** The warehouse is there exactly when `checked` found one: the importer is told "none" only for an install that never had one,
 * so one gone since (its rows would verify as nothing to compare) or come since (its rows never copied) stops the cutover. */
async function sameWarehouse(legacy: LegacyHost, rec: LegacyRecord) {
  const now = (await legacy.containers()).some(isWarehouse);
  if (hasWarehouse(rec) && !now) throw new Error("legacy's warehouse Postgres container, found at checked, is gone");
  if (!hasWarehouse(rec) && now) throw new Error("a legacy warehouse Postgres container appeared after checked found none: run the cutover again to copy it");
  const kept = hasWarehouse(rec) ? [] : await legacy.warehouseVolumes();
  if (kept.length) throw new Error(`legacy's warehouse data (${kept.join(", ")}) appeared after checked found none: run the cutover again to copy it`);
}
// The release's own Postgres image runs psql and pg_dump against legacy's databases.
const pgImage = (s: CutoverState) => s.to.images.postgres ?? "";

type FactsDeps = { legacy: LegacyHost; core: Pick<CoreSide, "disk" | "dockerDisk" | "installed" | "layoutMark"> };
/** The core on this host is this verb's: its vault names the attempt (`coreLeft`) that laid it out. */
const ours = async (core: Pick<CoreSide, "layoutMark">, ids: (string | null)[]) => {
  const mark = await core.layoutMark();
  return mark !== null && ids.includes(mark);
};
async function facts(d: FactsDeps, coreLeft: string | null, release: CoreManifest) {
  const containers = await d.legacy.containers();
  const units = await d.legacy.units();
  const ci = await d.legacy.ciFacts();
  const runners = ci.enabled ? ciRunnerCounts(units, ci.fleetOrg).counts.reduce((n, c) => n + c.count, 0) : 0;
  return {
    legacyUnits: units,
    ci,
    ciRunners: runners,
    runnerImage: Boolean(release.images["ci-runner"]),
    units: await d.legacy.unitNames(),
    disk: await d.core.disk(),
    dockerDisk: await d.core.dockerDisk(),
    sizes: await d.legacy.sizes(),
    coreInstalled: (await d.core.installed()) && !(await ours(d.core, [coreLeft])),
    dataElsewhere: await d.legacy.dataElsewhere(),
    frozen: (await d.legacy.status()).frozen,
    warehouseReadOnly: await d.legacy.warehouseReadOnly(),
    // No warehouse container means no warehouse only when no volume of it is left either.
    warehouseOrphans: containers.some(isWarehouse) ? [] : await d.legacy.warehouseVolumes(),
    // The held core runs only these two services in the shared project before reopen.
    clashes: containers.filter((c) => c.project === "aidenhq" && (c.service === "postgres" || c.service === "kernel")).map((c) => c.service),
    containers,
  };
}

async function step(d: CutoverDeps, s: CutoverState): Promise<CutoverResult> {
  const { legacy, core } = d;
  const P = core.cutoverPaths;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now ?? (() => new Date());
  try {
    if (WAREHOUSE_PHASES.has(s.phase)) await sameWarehouse(legacy, recOf(s));
    switch (s.phase) {
      case "checked": {
        await legacy.lockApply();
        const f = await facts(d, s.coreLeft, s.to);
        const problems = checkedProblems(f);
        if (problems.length) return { ok: false, why: problems.join("; ") };
        if (!f.containers.some(isWarehouse)) d.say?.(`cutover: ${NONE}`);
        // The importer's own verdict, read-only: the legacy release it supports, its census, the connections map and exactly one owner.
        await core.connections(s.connections);
        const legacyRec = { units: f.legacyUnits, containers: f.containers };
        await core.kernel(["import", "--check", "--from", s.legacyRoot, ...ownerArgs(s), "--connections", P.connections], s.to, { legacy: legacyRec });
        return { ok: true, legacy: legacyRec };
      }
      case "installed": {
        // Only a core this verb laid out (its vault names the attempt) is dropped: an earlier attempt's, or this one's, resumed.
        if (await core.installed()) {
          if (!(await ours(core, [s.coreLeft, s.attempt]))) return { ok: false, why: "the new-core data on this host was not laid out by this cutover: it is left as it is" };
          await core.discard();
        }
        await core.layout(s.to, s.attempt, (await ciArgs(legacy, s)).length > 0);
        // Board auth's key, before the kernel's first start (it signs cookies and decrypts the imported TOTP secrets).
        const secret = await legacy.authSecret();
        const have = await core.vaultRead("auth_secret");
        if (have === null) await core.vaultWrite("auth_secret", secret);
        else if (have !== secret) return { ok: false, why: "the new vault already holds a different auth_secret than legacy's auth.secret", marked: true };
        await core.startHeld(s.to, recOf(s));
        break;
      }
      case "precopied": {
        await core.connections(s.connections);
        await legacy.dumpAppSchemas(recOf(s), P.ddl);
        const local = s.local ?? (await commitLocal(d, s));
        await core.stage(s.to, local?.sha ?? undefined);
        await core.kernel(await importArgs(legacy, s, P, "pre"), s.to, { legacy: recOf(s) });
        return { ok: true, local };
      }
      case "frozen": {
        await legacy.freeze(true);
        // Running jobs may finish and claimed writes settle while their executors still run; jobs still running at the bound are
        // ended once the legacy kernel is stopped (ingress_stopped), so their rows stay `running` and the tail imports each as
        // interrupted. A write still claimed imports as unknown and is never sent again.
        // Legacy's CI runners drain in the same bound (legacy fleet-pause): an idle runner's unit stops at once, one running a job
        // finishes it; any still running a job at the bound is stopped, and the owner told which.
        const until = now().getTime() + DRAIN_MS;
        let idleAt: number | undefined;
        let said = "";
        for (;;) {
          const st = await legacy.status();
          const { busy } = await legacy.drainRunners(false);
          const at = now().getTime();
          const idle = st.running_jobs === 0 && busy.length === 0;
          if (idle && st.claimed_records === 0) break;
          // A claimed write whose executor reports a live wait is still settling: the window starts once no job runs and no wait is
          // reported, so a write whose wait just cleared still has the time to deliver its outcome.
          const settling = idle && st.claimed_records > 0 && (await legacy.claimedWaiting()) === 0;
          idleAt = settling ? (idleAt ?? at) : undefined;
          if (idleAt !== undefined && at - idleAt >= CLAIMED_MS) {
            d.say?.(`cutover: ${st.claimed_records} legacy write(s) still claimed ${CLAIMED_MS / 1000} s after the last job ended: each imports as unknown and is never sent again`);
            break;
          }
          if (at >= until) break;
          const waiting = `cutover: draining legacy: ${st.running_jobs} job(s) running, ${st.claimed_records} write(s) claimed, ${busy.length} CI runner(s) busy`;
          if (waiting !== said) d.say?.((said = waiting));
          await sleep(DRAIN_POLL_MS);
        }
        const cut = await legacy.drainRunners(true);
        if (cut.busy.length) d.say?.(`cutover: CI runners still running a job at the drain's end were stopped (${cut.busy.join(", ")}): re-run those jobs once the new core's runners are up`);
        await legacy.stopWriters();
        const interrupted = await legacy.runningJobs();
        const file = join(core.dumps, "cutover-paperclip.dump");
        await legacy.quiescePaperclip(recOf(s), pgImage(s));
        await legacy.dumpPaperclip(recOf(s), pgImage(s), file);
        await core.restorePaperclip(file);
        await legacy.stopPaperclip(recOf(s));
        return { ok: true, interrupted };
      }
      case "imported": {
        await core.connections(s.connections);
        await core.stage(s.to, s.local?.sha ?? undefined);
        const out = await core.kernel(await importArgs(legacy, s, P, "final"), s.to, { legacy: recOf(s) });
        return { ok: true, local: leftByImport(s.local, out) };
      }
      case "ingress_stopped": {
        await legacy.stopAllButWarehouse(recOf(s));
        const killed = await legacy.killJobs();
        await legacy.quiesceWarehouse(recOf(s));
        // Restaged from the stopped state; the vault copy goes into the new (encrypted) vault, which the tail stage empties.
        await core.connections(s.connections);
        await core.stage(s.to, s.local?.sha ?? undefined);
        // Each app's volume, with its app stopped, into the app the held kernel loaded; the tail carries its host and secrets. The
        // vault copy is unpacked only then, so a failed copy leaves none behind.
        const facts = await legacy.appHost();
        // A copy that fails is left behind by name and the move goes on: legacy keeps the original, and Aiden finishes it once the
        // new core is open (cutover/finish.ts).
        const left: { ref: string; why: string }[] = [];
        const orLeave = async <T>(what: string, run: () => Promise<T>): Promise<T | undefined> =>
          run().catch((e: unknown) => {
            left.push({ ref: `copy: ${what}`, why: why(e) });
            d.say?.(`cutover: ${what} stays behind: ${why(e)}`);
            return undefined;
          });
        for (const a of (await orLeave("the apps' volumes", () => core.appsPlan(s.to, facts, true))) ?? []) {
          const from = a.copy;
          if (from) await orLeave(`app ${a.app}'s volume`, () => core.copyAppVolume(s.to, a.app, from));
        }
        await legacy.archiveVault(P.archive);
        await core.legacyVault(P.archive);
        // Legacy's adapters are stopped now (one client per session): their sessions and keys go to the new adapters before the tail reads the vault.
        const mounts = await legacy.mounts();
        for (const line of (await orLeave("the chat adapters' sessions", () => core.carryAdapters(s.to, mounts.data ?? join(mounts.root, "data")))) ?? []) d.say?.(`cutover: ${line}`);
        // Legacy's own services are stopped too: their data and keys go to the release's before anything provisions new ones.
        for (const line of (await orLeave("legacy's own services' data", () => core.carryServices(s.to, mounts.data ?? join(mounts.root, "data")))) ?? []) d.say?.(`cutover: ${line}`);
        // The local code host's repositories, before the tail (whose settings may name the local instance repository).
        for (const line of (await orLeave("the local repositories", async () => core.carryLocalRepos(await legacy.localRepos()))) ?? []) d.say?.(`cutover: ${line}`);
        // What no official module owns is kept untouched in the archive (never a reason to stop); the tail lists it and files its report.
        const archived = await orLeave("the archive of what no module owns", async () => core.legacyArchive(s.to, await legacy.archiveWarehouse(recOf(s), join(P.kept, "warehouse"))));
        for (const line of archived ?? []) d.say?.(`cutover: ${line}`);
        await core.kernel([...(await importArgs(legacy, s, P, "tail")), "--legacy-vault", P.vault, ...(archived ? ["--archived", P.archived] : [])], s.to, { env: { [APP_HOST_ENV]: JSON.stringify(facts), [LEFT_ENV]: JSON.stringify(left) }, legacy: recOf(s) });
        return { ok: true, interrupted: [...new Set([...s.interrupted, ...killed])].sort() };
      }
      case "verified":
        // `aidenhq verify` exits 0 only when every check passes; it runs while the warehouse still answers and before `open`.
        await core.kernel(["verify", "--from", P.staged, "--pc-schema", "cutover_pc"], s.to, { legacy: recOf(s) });
        await core.prepared(GATE_MS);
        break;
      case "reopening":
        await legacy.disable(recOf(s));
        await core.kernel(["accounts", "--live"], s.to);
        await core.route(s.to);
        // A lost reply from open may still have written the row: /ready decides.
        await core.open(s.to.release).catch(() => undefined);
        await core.ready(GATE_MS);
        break;
      case "good":
        await core.adopt(s.to, s.manifestSha256);
        await legacy.delete(recOf(s));
        await core.unstage();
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
        if (paperclip) undo.push(["resetting Paperclip", () => legacy.resetPaperclip(recOf(s))]);
        undo.push(["lifting the freeze", () => legacy.freeze(false)], ["restarting legacy", () => legacy.restore(recOf(s))]);
        // The local modules' commit is undone by a revert (legacy ignores the manifests, so a failed revert is told, never a failed rollback).
        const git = await legacy.instanceGit().catch(() => null);
        if (git)
          await git.revert(s.attempt, `revert: protocol 2 manifests for the local modules (the cutover to ${s.to.release} was rolled back)`).catch((e: unknown) =>
            d.alerts.alert(said(s, "local-revert"), `The cutover was rolled back, but its commit of the local modules' manifests in the instance repository could not be reverted (${why(e)}): legacy ignores those files, so revert it by hand when convenient.`),
          );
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

/**
 * Legacy's local modules ported by the release's codemod and their manifests committed to the instance repository as one commit
 * (legacy's own files untouched): the commit the import pins each module that ports clean at. Null without an instance checkout;
 * a checkout not under git is ported for its report only (nothing is committed or pinned). A resumed step finds this attempt's
 * commit again instead of making another.
 */
async function commitLocal(d: CutoverDeps, s: CutoverState): Promise<CutoverState["local"]> {
  if (!(await d.legacy.mounts()).instance) return null;
  const port = await d.core.localPort(s.to, true);
  for (const m of port.modules) d.say?.(`cutover: ${m.line}`);
  const modules = port.modules.map(({ module, agents, apps, line }) => ({ module, agents, apps, line }));
  const git = await d.legacy.instanceGit();
  if (!git) return { sha: null, made: false, modules, left: modules.map((m) => m.module) };
  const files = port.modules.filter((m) => m.written).map((m) => `modules/${m.module}/manifest.yaml`);
  const { sha, made } = await git.commit(port.dir, files, `feat(modules): protocol 2 manifests for the local modules (cutover to ${s.to.release})`, s.attempt);
  return { sha, made, modules, left: port.modules.filter((m) => m.state === "needs_agent").map((m) => m.module) };
}

/** The local modules the final import left off (a pin refused, a load that failed), added to those the port left off. */
function leftByImport(local: CutoverState["local"], out: string): CutoverState["local"] {
  if (!local) return local;
  let refs: string[] = [];
  try {
    refs = StageOut.parse(JSON.parse(out)).report.listed.filter((l) => l.kind === "local_module").map((l) => l.ref);
  } catch {
    // ignore: an answer without a report names none (the archive then holds the port's own list)
  }
  return { ...local, left: [...new Set([...local.left, ...refs.filter((r) => local.modules.some((m) => m.module === r))])].sort() };
}

// After the commit point nothing rolls back: a failed check is told once and fixed forward.
async function finish(d: CutoverDeps, s: CutoverState) {
  // The local modules' commit reaches the instance repository's remote as legacy's instance bumps did; a failure is told, not fatal.
  const git = await d.legacy.instanceGit().catch(() => null);
  if (git && s.local?.made) await git.push().then((line) => line && d.say?.(`cutover: instance repository ${line}`), (e: unknown) => d.alerts.alert(said(s, "local-push"), `AidenHQ runs on ${s.to.release}, but the commit of the local modules' manifests could not be pushed from the instance repository (${why(e)}): push it from ${git.dir}.`));
  const left = s.local?.modules.filter((m) => s.local?.left.includes(m.module)) ?? [];
  if (left.length) {
    const facts = await d.legacy.appHost();
    for (const m of left) {
      // After the commit point a failed archive is told, never a reason to skip the rest of the finish.
      await d.core.archiveLocal(m, facts).then(
        (at) => d.say?.(`cutover: local module ${m.module} stays off; its legacy data is kept in ${at}`),
        (e: unknown) => d.alerts.alert(said(s, `archive:${m.module}`), `Local module ${m.module} stays off, and its legacy data could not be archived (${why(e)}): it is still where legacy kept it.`),
      );
    }
  }
  await d.core.exposure().catch((e: unknown) => d.alerts.alert(said(s, "exposure"), `AidenHQ runs on ${s.to.release}, but your board's address could not be carried over (${why(e)}): it is on local for now.`));
  const route = await d.core.verifyRoute().catch((e: unknown) => ({ ok: false as const, hop: why(e) }));
  if (!route.ok) await d.alerts.alert(said(s, "route"), `AidenHQ runs on ${s.to.release}, but its route failed (${route.hop}): run the installer again to repair access.`);
  await d.core.kernel(["import", "--report", "--post"], s.to);
}

/**
 * The best-effort checks that need the release's own services, run once the caller has released the updater lock: the kernel's host
 * apply (which places module services such as monitoring and primer-server) waits on that lock, so a check run under it looks at
 * services that are not there yet and holds the placement back for as long as it waits. A service or adapter still starting
 * answers waiting, so the check retries it rather than recording a problem.
 */
export async function afterGood(d: Pick<CutoverDeps, "core" | "alerts" | "say">, s: CutoverState) {
  // Each connection's live sign-in check: one still starting is retried, and a definite failure marks it needs_connect and is told once.
  await d.core.kernel(["signin-check"], s.to).catch((e: unknown) => d.alerts.alert(said(s, "signin"), `A connection could not be checked after the cutover: ${why(e)}`));
}

function tell(d: CutoverDeps, s: CutoverState) {
  if (s.phase === "good") return d.alerts.alert(said(s, "good"), `AidenHQ moved to the new core (${s.to.release}). Sign in once with your password and authenticator.`, "info");
  if (s.phase === "rolled_back") return d.alerts.alert(said(s, "rolled_back"), `The cutover stopped and legacy runs again as before (${s.why ?? "no reason recorded"}).`, "info");
  if (s.phase === "failed") return d.alerts.alert(said(s, "failed"), `The cutover did not start: ${s.why ?? "no reason recorded"}. Nothing changed.`, "info");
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
  // A new attempt only: a resume or a rollback runs on the release it recorded.
  const hop = checkpointRefusal(o.release);
  if (hop) throw new Refused(hop);
  const now = d.now ?? (() => new Date());
  const start: CutoverState = {
    phase: "checked", legacyRoot: root, owner: o.owner ?? null, connections: o.connections ?? {}, to: o.release, manifestSha256: o.manifestSha256, attempt: now().toISOString(),
    legacy: null, local: null, interrupted: [], coreLeft: cur?.coreLeft ?? null, settled: false, last: null, why: null, at: "",
  };
  return drive(d, start);
}

/**
 * What `checked` would find, and each legacy app with what carries into it. Read only: no lock and no write; the release's kernel
 * image is pulled to read the apps (a one-shot with legacy mounted read-only). Returns the reasons it would stop (none: it would go on).
 */
export async function cutoverDryRun(d: FactsDeps & { core: Pick<CoreSide, "appsPlan" | "connectionsPlan" | "localPort">; legacy: Pick<LegacyHost, "connectionFacts" | "mounts">; store: CutoverStore; say(line: string): void }, root: string, release: CoreManifest): Promise<string[]> {
  const cur = await d.store.read();
  const hop = checkpointRefusal(release);
  if (hop) throw new Refused(hop);
  const f = await facts(d, cur?.coreLeft ?? null, release);
  const problems = checkedProblems(f);
  d.say(cur ? `dry run: a cutover of ${cur.legacyRoot} is recorded at ${cur.phase}` : `dry run: would cut ${root} over to ${release.release}`);
  d.say(problems.length ? `dry run: checked would stop: ${problems.join("; ")}` : "dry run: the host checks pass; the importer checks the legacy release and the owner at checked");
  if (!problems.length && !f.containers.some(isWarehouse)) d.say(`dry run: ${NONE}`);
  try {
    // Each local module as the codemod ports it: "ports clean" or "needs an agent" (it stays off; never a reason to stop).
    for (const m of (await d.core.localPort(release, false)).modules) d.say(`dry run: ${m.line}`);
    const apps = await d.core.appsPlan(release, await d.legacy.appHost(), false);
    d.say(apps.length ? `dry run: ${apps.length} legacy apps (as the release's own modules declare them)` : "dry run: legacy has no apps");
    for (const a of apps) d.say(`dry run: app ${a.line}`);
    // What carries of the connections: the adapters' sessions and keys, and each sign-in, key and address the vault holds.
    const [facts, mounts] = [await d.legacy.connectionFacts(), await d.legacy.mounts()];
    const data = mounts.data ?? join(mounts.root, "data");
    const adapters = adapterPlans(release, { dataHas: (rel) => existsSync(join(data, rel)), vaultNames: facts.files.filter((f) => !f.includes("/")) });
    for (const a of adapters) d.say(`dry run: ${adapterLine(a)}`);
    // Official modules' own services legacy ran (self-hosted Primer's database and documents), as the carry will copy them.
    for (const p of servicePlans(release, { dataHas: (rel) => existsSync(join(data, rel)), vaultNames: facts.files.filter((f) => !f.includes("/")) })) d.say(`dry run: ${serviceLine(p)}`);
    for (const c of await d.core.connectionsPlan(release, facts)) d.say(`dry run: connection ${c.line}`);
    // Legacy's CI runners as the import sets `ci_runners`: each org, its count and the runner group it registers in.
    for (const line of ciRunnerLines(f.legacyUnits, f.ci)) d.say(`dry run: ${line}`);
    if (facts.files.includes("grafana_admin_password")) d.say("dry run: grafana: legacy's database is not carried; once the release has placed monitoring's Grafana, the updater makes a Viewer service-account token through its API with the admin password (carried) as soon as Grafana is up, and stores it in the vault (grafana_service_account_token)");
  } catch (e) {
    // The cutover reads the same plan, so a dry run that cannot is a failed one.
    const p = `the apps and connections could not be read: ${why(e)}`;
    d.say(`dry run: ${p}`);
    problems.push(p);
  }
  return problems;
}

/**
 * The root verb. The release is named and verified like any explicit update. The importer derives each legacy event
 * connection's source and account from the release's manifests;
 * `--connections <file>` overrides an entry.
 */
export async function cutoverCli(o: { root: string; release: string; owner?: string; connections?: string; rollback: boolean; dryRun: boolean }): Promise<number> {
  const say = (line: string) => console.log(line);
  try {
    const root = realpathSync(o.root);
    const source = github();
    // A cut release, checked end to end: only a new attempt (and a dry run) needs one.
    const verified = async () => {
      const published = await fetchPublished(source, o.release);
      const m = verifyManifest(published.raw, { assetSha256: published.sha256, running: null, origin: "cli", review: null });
      if ("needsSelfUpdate" in m) throw new Refused(`${o.release} needs a newer updater: run the installer for it first`);
      return { manifest: m, sha256: published.sha256 };
    };
    const { BIN, sha256File, wire } = await import("./wire.ts");
    const w = wire({ say });
    const legacy = legacyHost({ root });
    const install = w.installDeps({});
    const core = cutoverCore({
      paths: Paths,
      exec,
      host: w.host,
      setup: hostSetup({ run: exec, paths: Paths, log: say }),
      // The master key is made here, for an owner who is not at a terminal: told where it is (never its value).
      seed: async (skip) => {
        if (seedFiles(Paths, undefined, { skip })) await w.store.alert("master-key", masterKeyNote(masterKeyFile(Paths)));
      },
      legacy,
      store: w.store,
      stateDir: STATE_DIR,
      verifyRoute: async () => {
        const r = await w.verifyExposure(w.expo.read());
        return r.ok ? { ok: true } : { ok: false, hop: r.hop };
      },
      bin: BIN,
      updater: async (release) => {
        const want = release.updater[archKey()];
        const have = existsSync(BIN) ? `sha256:${await sha256File(BIN)}` : null;
        if (have === want) return;
        // replaceBinary keeps the binary it replaces: the one running this cutover stands in for a missing one.
        if (!have) {
          mkdirSync(dirname(BIN), { recursive: true });
          copyFileSync(process.execPath, BIN);
        }
        await replaceBinary({ source, release: release.release, sha256: want, bin: BIN, stateDir: STATE_DIR });
      },
      // Legacy's tailscale or public board, with the addresses it had (kept-addresses.ts): its serve rules go only where Caddy takes over.
      exposure: async () => {
        const notes = await carryExposure({
          mode: await legacy.exposureMode(),
          current: w.expo.read(),
          addresses: () => legacy.addresses(),
          domain: () => legacy.exposureDomain(),
          resolve: (mode, domain) => install.exposure.resolve(mode, domain),
          kept: w.kept,
          front: w.cfg.read().front,
          retire: (pick) => legacy.retireServe(pick),
          switch: (previous, next) => install.exposure.switch(previous, next),
          appsNode: () => legacy.appsNode(),
          startNode: (node, ip) => startAppsNode({ run: exec, node, ip, dir: join(Paths.data, "apps-node") }),
        });
        if (notes.length) await w.store.alert("cutover:addresses", `Your board kept its address, but ${notes.join("; ")}.`);
      },
    });
    const store = cutoverStore(STATE_DIR);
    if (o.dryRun) return (await cutoverDryRun({ legacy, core, store, say }, root, (await verified()).manifest)).length ? 1 : 0;
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const end = await withLock(STATE_DIR, async () => {
      // A resume or a rollback runs on the release it recorded, without GitHub: legacy may be frozen and the network away.
      const cur = await store.read();
      const fresh = !cur || cur.phase === "failed" || (cur.phase === "rolled_back" && cur.settled);
      const deps = { legacy, core, store, alerts: w.store, say };
      if (!fresh || o.rollback) {
        if (!cur) throw new Refused("no cutover is recorded: there is nothing to roll back");
        return cutover(deps, root, { release: cur.to, manifestSha256: cur.manifestSha256, rollback: o.rollback });
      }
      // Only a new attempt reads the override: a resume or a rollback never needs it (it may be gone by then).
      const connections = o.connections ? Connections.parse(JSON.parse(readFileSync(o.connections, "utf8"))) : {};
      const v = await verified();
      return cutover(deps, root, { release: v.manifest, manifestSha256: v.sha256, ...(o.owner ? { owner: o.owner } : {}), connections, rollback: false });
    });
    // The lock is free now: the host apply places the release's module services, and only then are they checked. Both checks are
    // idempotent, so running the verb again after an interruption repeats them (a settled `good` returns at once and comes here).
    if (!o.rollback && end.phase === "good") await afterGood({ core, alerts: w.store, say }, end);
    say(`cutover: ${end.phase}${end.why ? ` (${end.why})` : ""}`);
    return end.phase === "good" || (end.phase === "rolled_back" && o.rollback) ? 0 : 1;
  } catch (e) {
    console.error(`cutover: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

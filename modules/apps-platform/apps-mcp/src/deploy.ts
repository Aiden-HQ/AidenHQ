// Deploy engine. Running containers are the runtime's (runtime.ts: compose on the host, or Kubernetes); resolving an app's
// compose file is `docker compose config` (no daemon). exec, checkout and the health probe are injected.
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { relative } from "node:path";
import { checkSources, sandbox, serializeCompose, withSecrets, type ComposeJson } from "./policy.js";
import { pickService } from "./run.js";
import { MANIFEST_FILE, parseManifest } from "./manifest.js";
import { PlatformFault, failed, probeResult, summary, type Declared, type Finding, type ProbeResult } from "./checks.js";
import { PREVIEW_NAME, type App } from "./registry.js";
import { missingSecrets, placeholders } from "./database.js";
import type { Deploy, Store } from "./store.js";
import type { LocalAppBuild } from "./local-build.js";
import { composeRuntime, type Runtime } from "./runtime.js";
import { Refused } from "./kube-runtime.js";

export interface Deps {
  /** `both`: stdout and stderr together. A failure throws with `stdout` and `killed` (timed out) attached. */
  exec: (args: string[], opts?: { env?: Record<string, string>; timeout?: number; both?: boolean }) => Promise<string>;
  checkout: (app: App, sha?: string) => Promise<{ sha: string; dir: string }>;
  /** Is the app serving now, and how long the probe took: app_check reports its own, not a deploy's wait. */
  probe: (app: App) => Promise<ProbeOutcome>;
  /** Why the app's last health probe failed (its class), when it did: platform.ts `failures`. */
  probeFailure?: (app: App) => string | undefined;
  /** The light post-deploy probes beyond health (checks.ts: render, agent) on the running app. */
  check?: (app: App, declared: Declared) => Promise<ProbeResult[]>;
  /**
   * The identity gate (checks.ts identityProbes) on the running app: a security gate, so a probe that couldn't run fails it.
   * undefined: the app has no HTTP door to probe.
   */
  identity?: (app: App) => Promise<ProbeResult | undefined>;
  store: Store;
  appsData: string;
  secretsDir: string; // the vault's apps/ dir as this container sees it
  hostSecretsDir: string; // the same dir as the Docker daemon (host) sees it
  identityKeysHostFile: string; // the identity public keys (vault identity/keys.json) as the Docker daemon sees it
  /** Is the apps' tailnet node this instance's door right now (tailnet.ts tailnetNode)? Read at each deploy. */
  tailnetNode: () => boolean;
  /** Exposes the deployed app on the apps' tailnet node (platform.ts syncEdge). */
  expose?: (app: App) => Promise<void>;
  /**
   * After a deploy recorded healthy (never a preview, a rollback or an auto-rollback): the kernel's `app.deployed` event on the
   * apps connection (platform.ts), keyed by the deploy's row id. Its failure is logged by the caller, never the deploy's.
   */
  deployed?: (app: App, e: { id: number; sha: string }) => Promise<void>;
  /** database: warehouse — the app's login and its DATABASE_URL secret (database.ts). */
  provisionDb?: (app: App) => Promise<void>;
  /** An app with `calls:`: a new credential in its vault dir (principal.ts), and the kernel's apps listener its code calls. */
  appCredential?: (app: App) => Promise<void>;
  toolsUrl?: string;
  log?: { info: (o: object, m: string) => void };
  /** A local module's app service image, built in a build box from the exact commit (local-build.ts kernelBuilder). */
  buildLocalImage?: (b: LocalAppBuild) => Promise<string>;
  /** Hosted: every built service's image, from its context folder in the checkout (local-build.ts contextBuilder). */
  buildContext?: (b: { app: string; service: string; dir: string }) => Promise<string>;
  /** Where the app's containers run; default the host's Docker through compose. */
  runtime?: Runtime;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}
/**
 * A health probe's own result and elapsed milliseconds (platform.ts probe). `fault`: the probe couldn't run because the
 * platform's own Docker call failed; that is the platform's, never the app's, and no incident follows from it.
 */
export interface ProbeOutcome { ok: boolean; ms: number; fault?: string }

/**
 * `unknown`: the app started and is running, but the platform couldn't run its own identity gate, so the commit was neither
 * verified nor failed. It opens no incident, is never a healthy record (no rollback target evidence, no app.deployed), and
 * the next deploy or a re-deploy of the commit checks it again.
 */
export interface Result { sha: string; status: "healthy" | "rolled_back" | "failed" | "build_failed" | "unknown"; images: string[]; previous?: string; checks?: ProbeResult[]; stopped?: string }

/** Why a refused deploy left the app stopped: its rollback target answers without the platform's sign-in too. */
export const STOPPED_OPEN = "stopped: answers without the platform's sign-in";
/** A `compose down` that failed: the app may still be serving, so its running revision is not confirmed stopped. */
export const TEARDOWN_FAILED = "teardown failed: it may still be serving";
/** A rollback target whose identity could not be confirmed is stopped: nothing unverified is left serving. */
export const STOPPED_UNCONFIRMED = "stopped: its identity could not be confirmed";

export const NOTE = "code only was redeployed; volumes and data were not restored";
/** A same-commit redeploy's records start with this (loops.ts retries a build failure of one and names its incident). */
export const SAME_COMMIT = "same-commit redeploy";
/** Why a same-commit redeploy (redeploy) withholds the app's routes until it is recorded healthy. */
export const ANONYMOUS_PENDING = "redeploying for the apps node's sign-in: its anonymous setting is unverified";
/** Why a deploy whose identity gate couldn't run withholds the app's routes until a deploy is recorded healthy. */
export const GATE_PENDING = "deploying: its identity gate couldn't be checked";

/** What a build_failed record says when the attempt started nothing: the running containers are as they were (runPlan reads it). */
export const NOTHING_STARTED = "nothing was started, the running revision is unchanged";
/** A local module's app service the build box couldn't build: the deploy records it as the commit's build_failed. */
class BuildFailed extends Error {
  constructor(readonly sha: string, message: string) { super(message); }
}

/** A thrown value's own message, bounded; anything else is its string form. */
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).trim().slice(0, 160);

export function createEngine(d: Deps) {
  const now = d.now ?? Date.now;
  /** The health wait's failure text, with the probe's recorded class when there is one: the class names what failed. */
  const notHealthy = (app: App): string => {
    const why = d.probeFailure?.(app);
    return `not healthy within ${app.health.grace_sec}s${why ? `: ${why}` : ""}`;
  };
  const sleep = d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const locks = new Set<string>();
  let draining = false;
  const project = (app: App) => `app-${app.name}`;
  const rt = d.runtime ?? composeRuntime({ exec: d.exec, appsData: d.appsData });
  const dir = (app: App) => `${d.appsData}/.platform/${app.name}`; // platform-only (see policy.ts)
  const sandboxed = (app: App) => `${dir(app)}/compose.sandboxed.json`;
  type Opts = { timeout?: number; both?: boolean };
  const docker = (app: App, args: string[], o: Opts = {}) => d.exec([...(app.host === "local" ? [] : ["--context", app.host]), ...args], { env: { APPS_DATA: d.appsData }, ...o });

  /** The newest good deploy that may be returned to: one found answering without sign-in is never a target again. */
  const usableGood = (good: Deploy[]): Deploy | undefined => good.find((g) => !g.disqualified);

  /**
   * The previous good deploy a manual rollback returns to. The boundary of the current commit comes first (a commit
   * redeployed repeatedly does not become its own predecessor), then targets found open are skipped, so a disqualified
   * newest row cannot hide every older target.
   */
  const rollbackTarget = (good: Deploy[]): Deploy | undefined => {
    const first = good.findIndex((g) => g.sha !== good[0]?.sha);
    return first < 0 ? undefined : good.slice(first).find((g) => !g.disqualified);
  };

  async function exclusive<T>(app: App, fn: () => Promise<T>): Promise<T> {
    if (draining) throw new Error("apps-mcp is shutting down: not starting new work");
    if (locks.has(app.name)) throw new Error(`deploy in progress for ${app.name}`);
    locks.add(app.name);
    try {
      return await fn();
    } finally {
      locks.delete(app.name);
    }
  }

  /** Checks out sha, resolves and sandboxes its compose file, writes it for deploying. Nothing is running yet. */
  async function prepare(app: App, sha?: string): Promise<{ sha: string; images: string[]; declared: Declared }> {
    if (app.database) await d.provisionDb?.(app);
    await d.appCredential?.(app);
    // A module app's declared secrets ship in the product (its compose and the names are the platform's), so a fresh install
    // gets a random value for each one the vault lacks. An instance app's secrets are the owner's real credentials: missing
    // ones are refused below, never invented. A module app deployed before is not fresh: its data (a warehouse's pgdata)
    // still holds the old password, so a file lost from the vault is restored, never replaced by a new random one.
    if (app.module) {
      const lost = missingSecrets(d.secretsDir, app);
      if (lost.length && app.stateful && d.store.recentDeploys(app.name, 1).length)
        throw new Error(`declared secrets for ${app.name} are missing from the vault (apps/${app.name}/<KEY>): ${lost.join(", ")}; it was deployed before, so its data still holds the old values: restore the files, don't generate new ones`);
      const wrote = placeholders(d.secretsDir, app);
      if (wrote.length) d.log?.info({ app: app.name, keys: wrote }, `generated ${wrote.length} declared secret(s) for ${app.name}`);
    }
    // Each declared secret is a file in the vault (apps/<app>/<KEY>), mounted into the app as /run/secrets/<KEY>.
    const missing = app.secrets.filter((k) => !existsSync(`${d.secretsDir}/${app.name}/${k}`));
    if (missing.length) throw new Error(`missing secrets for ${app.name} in the vault (apps/${app.name}/<KEY>): ${missing.join(", ")}`);
    const co = await d.checkout(app, sha);
    const base = `${co.dir}/${app.path}`;
    checkSources(`${base}/${app.compose}`, co.dir, base);
    // The app's manifest (custom roles, default role) is checked before anything starts: an invalid one refuses the deploy.
    const manifestFile = `${base}/${MANIFEST_FILE}`;
    const manifest = parseManifest(existsSync(manifestFile) ? readFileSync(manifestFile, "utf8") : undefined);
    // --env-file /dev/null, so no stray .env in the repo is read and no secret value is interpolated; the process env is
    // clean (see platform.ts exec). Secrets are added as file mounts after the sandbox (withSecrets).
    const out = await docker(app, ["compose", "--project-directory", base, "-f", `${base}/${app.compose}`, "--env-file", "/dev/null", "-p", project(app), "config", "--format", "json"]);
    const sb = withSecrets(sandbox(JSON.parse(out) as ComposeJson, app, { APPS_DATA: d.appsData }).compose, app, d.hostSecretsDir, d.identityKeysHostFile, d.tailnetNode(), d.toolsUrl);
    // A local module's app (instance code) never builds on the host: each built service runs the image the build box made from
    // the exact commit, and compose never builds it (`up --build` then has nothing to build).
    // Hosted, every app's built service is: the cluster runs only registry images.
    if (app.source === "instance" || d.buildContext) {
      for (const [n, svc] of Object.entries<any>(sb.services ?? {})) {
        if (!svc.build) continue;
        // The box builds the context's Dockerfile as it is, into this host's daemon: no other build option, no other host.
        const extra = Object.keys(svc.build).filter((k) => !["context", "dockerfile"].includes(k));
        if (extra.length) throw new Error(`${app.name}: ${n}: ${d.buildContext ? "a hosted" : "an instance"} app's build takes only a context and its Dockerfile (not ${extra.join(", ")})`);
        if (app.host !== "local") throw new Error(`${app.name}: an instance app with a build runs on this host only (host: local)`);
        if (d.buildContext) {
          if (String(svc.build.dockerfile ?? "Dockerfile") !== "Dockerfile") throw new Error(`${app.name}: ${n}: a hosted app's build uses its context's Dockerfile`);
          svc.image = await d.buildContext({ app: app.name, service: n, dir: String(svc.build.context) }).catch((e: Error & { commit?: boolean }) => { throw e.commit ? new BuildFailed(co.sha, `${n}: ${String(e.message)}`) : e; });
          delete svc.build;
          continue;
        }
        // The context as the instance tree names it: the kernel builds only this app's own folder, at its pin.
        if (!d.buildLocalImage) throw new Error(`${app.name}: ${n} builds from the instance repo, and this service has no build box to build it in`);
        // A build the kernel says failed is the commit's (build_failed, counted toward the auto-deploy retry limit); a host
        // that can't build now (a transport error, a 503) is a prepare error, tried again next tick without spending an attempt.
        // Either way nothing has started, and what runs keeps running.
        svc.image = await d.buildLocalImage({ app: app.name, service: n, context: relative(co.dir, String(svc.build.context)), dockerfile: String(svc.build.dockerfile ?? "Dockerfile"), commit: co.sha }).catch((e: Error & { commit?: boolean }) => { throw e.commit ? new BuildFailed(co.sha, `${n}: ${String(e.message)}`) : e; });
        svc.pull_policy = "never";
        delete svc.build;
      }
    }
    mkdirSync(dir(app), { recursive: true });
    // Already escaped by `docker compose config` (serializeCompose). Holds no secret values (secrets are file mounts).
    writeFileSync(sandboxed(app), serializeCompose(sb), { mode: 0o600 });
    return { sha: co.sha, images: Object.entries<any>(sb.services ?? {}).map(([n, s]) => s.image ?? `${project(app)}-${n}`), declared: manifest.checks ?? {} };
  }

  const snapshot = (app: App) => rt.snapshot(app);

  /**
   * Healthy within the grace period: health.url answers; without one, the containers run (the probe) and stay up through
   * the whole period, each running throughout with its RestartCount unchanged, so a restart loop is unhealthy even when a
   * container is momentarily running.
   */
  async function waitHealthy(app: App): Promise<boolean> {
    const deadline = now() + app.health.grace_sec * 1000;
    const start = app.health.url ? new Map<string, string>() : await snapshot(app).catch(() => new Map<string, string>());
    if (!start.size) {
      for (;;) {
        if ((await d.probe(app).catch(() => ({ ok: false, ms: 0 }))).ok) return true;
        if (now() >= deadline) return false;
        await sleep(3000);
      }
    }
    const steady = (s: Map<string, string>) => s.size === start.size && [...start].every(([id, v]) => v.startsWith("true ") && s.get(id) === v);
    if (!steady(start)) return false;
    while (now() < deadline) {
      await sleep(Math.min(3000, deadline - now()));
      if (!steady(await snapshot(app).catch(() => new Map<string, string>()))) return false;
    }
    return (await d.probe(app).catch(() => ({ ok: false, ms: 0 }))).ok;
  }

  /**
   * The post-deploy checks (checks.ts) after the health wait: health's own result, then render and agent on a healthy app.
   * One attempt each. A probe that couldn't run is a warning, never a failure.
   */
  async function verify(app: App, healthy: boolean, declared: Declared, live?: { ms: number }): Promise<ProbeResult[]> {
    // Never the url's path: a health url can carry a token in its path or query, and this text lands in deploy records.
    const where = app.health.url ? "*" : "containers";
    if (!healthy) {
      // app_check's own probe says how long it took, so a live failure can't read as a deploy's grace wait.
      const why = d.probeFailure?.(app);
      const what = live ? `${why ?? "health probe failed"} (${live.ms}ms)` : notHealthy(app);
      return [probeResult("health", where, [{ hard: true, what }])];
    }
    const id = await identity(app);
    const rest = await (d.check?.(app, declared) ?? Promise.resolve([])).catch((e) => [probeResult("render", "*", [{ hard: false, what: `the checks couldn't run (${String((e as Error).message ?? e).slice(0, 120)})` }])]);
    return [probeResult("health", where, []), ...(id ? [id] : []), ...rest]; // identity before the rest: summary() keeps its sentence
  }

  /**
   * The identity gate. A probe that answers is judged; one the platform couldn't run at all (PlatformFault) is a non-hard
   * `probe_fault` finding, never a hard one, so it doesn't fail the deploy. Any other throw is a failure inside the scan's
   * own findings and stays a hard `unconfirmed` finding, as before.
   */
  const identity = (app: App): Promise<ProbeResult | undefined> =>
    (d.identity?.(app) ?? Promise.resolve(undefined)).catch((e) => e instanceof PlatformFault
      // Not a hard finding (the app isn't at fault), but not a pass either: `ok:false` keeps app_check from reading a probe
      // that never ran as the gate having passed. `fault` is what the deploy and rollback paths key on.
      ? { ...probeResult("identity", "*", [{ hard: false, verdict: "fault", what: `not checked: ${String(e.message).slice(0, 160)}` }]), ok: false, fault: String(e.message).slice(0, 160) }
      : probeResult("identity", "*", [{ hard: true, verdict: "unconfirmed", what: `couldn't confirm the app refuses requests without the platform's sign-in (${message(e)})` }]));

  /** The identity probe the platform couldn't run: non-hard, so the deploy isn't failed, but it proves nothing either way. */
  const identityFault = (id: ProbeResult | undefined): Finding | undefined => (id?.findings ?? []).find((f) => f.verdict === "fault");

  /**
   * Stops every container of the app. The running commit is forgotten only once the stop is confirmed; the outcome is
   * what callers report: undefined when stopped, TEARDOWN_FAILED when `down` failed.
   */
  const halt = async (app: App): Promise<string | undefined> => {
    try {
      await rt.down(app);
    } catch {
      // Something may still be serving and its identity is not confirmed: withdraw the app's routes until a deploy is
      // recorded healthy. Nothing else proves what is up, whatever the history says. The edge is re-read right here, so no
      // caller has to remember to: until the next reconcile tick a route would otherwise keep serving what `down` missed.
      // A repeated failure on an already-withheld app changes nothing on the edge, so it is not read again.
      // ignore: the edge is reconciled again on the next tick
      if (d.store.withhold(app.name, TEARDOWN_FAILED)) await d.expose?.(app).catch(() => {});
      return TEARDOWN_FAILED;
    }
    d.store.clearRunning(app.name);
    return undefined;
  };

  /** The identity findings' verdicts (checks.ts): no wording matched, so rewording a message changes nothing. */
  const hardIdentity = (id: ProbeResult | undefined) => (id?.findings ?? []).filter((f) => f.hard);
  /** A probe that could not run at all (a timeout, no answer): a platform fault, so it fails this attempt only. */
  const unconfirmedIdentity = (id: ProbeResult | undefined) => hardIdentity(id).length > 0;

  /**
   * Stops a rollback target that must not serve again, and makes sure no later attempt picks it: one found answering without
   * the platform's sign-in (STOPPED_OPEN), or one that answered only with errors (STOPPED_UNCONFIRMED). A confirmed stop
   * goes into the confirmed-stop history; a failed `down` proves nothing about what still runs, so that row stays `healthy`
   * but disqualified. Either way the edge is re-read before returning: `halt()` withdrew the routes when `down` failed, and
   * a confirmed stop leaves nothing to serve (the running row is cleared), so no route may outlive the call on the tick.
   */
  async function stopUnsafeTarget(app: App, id: ProbeResult | undefined, good: Deploy[], sha: string, note: string): Promise<string | undefined> {
    const v = new Set(hardIdentity(id).map((f) => f.verdict));
    // Only these two say something about the app itself, and neither may serve again. No finding at all is a pass; any
    // other hard finding (a failure that carries no verdict, e.g. identityPorts could not read a required port) proves
    // nothing either way, so it is left to `unconfirmedIdentity`: the attempt fails and the target is probed again.
    const why = v.has("open") ? STOPPED_OPEN : v.has("errored") ? STOPPED_UNCONFIRMED : undefined;
    if (!why) return undefined;
    const left = await halt(app);
    for (const g of good) if (g.sha === sha) left ? d.store.disqualify(g.id, `${why}; ${left}`) : d.store.markRolledBack(g.id, `${why}${note}`);
    // ignore: the edge is reconciled again on the next tick
    if (!left) await d.expose?.(app).catch(() => {});
    return left ? `${why}; ${left}` : why;
  }

  const record = async (app: App, r: Result, by: string, detail = ""): Promise<number> => {
    const id = d.store.addDeploy({ app: app.name, sha: r.sha, images_json: JSON.stringify(r.images), by, at: now(), status: r.status, detail });
    // A healthy record is the proof that what is up is the commit that was checked: serve it again, and re-read the edge
    // now, so a rollback that lifts an earlier teardown hold reports a URL that works rather than one that waits a tick.
    // ignore: the edge is reconciled again on the next tick
    if (r.status === "healthy" && d.store.unwithhold(app.name)) await d.expose?.(app).catch(() => {});
    return id;
  };

  /**
   * prepare + up + health. A failed `up` (a build or host error) resolves `ok: false` with `built: false`; prepare errors
   * propagate (nothing changed).
   */
  async function apply(app: App, sha?: string): Promise<{ sha: string; images: string[]; declared: Declared; ok: boolean; err?: string; built: boolean; untouched?: true }> {
    const p = await prepare(app, sha).catch((e) => {
      if (e instanceof BuildFailed) return { sha: e.sha, images: [], declared: {}, failed: e.message.slice(0, 300) };
      throw e;
    });
    // Nothing started: what runs is untouched (no rollback, no stop).
    if ("failed" in p) return { sha: p.sha, images: p.images, declared: p.declared, ok: false, err: p.failed, built: false, untouched: true };
    try {
      await rt.up(app, composeOf(app), p.sha);
    } catch (e) {
      // A preflight refusal wrote no object: what runs is untouched, as a build failure is (no rollback, no stop, no one-shot rerun).
      if (e instanceof Refused) return { ...p, ok: false, err: String(e.message).slice(0, 300), built: false, untouched: true };
      return { ...p, ok: false, err: String((e as Error).message).slice(0, 300), built: false };
    }
    d.store.setRunning(app.name, p.sha); // its containers are up now, healthy or not
    const ok = await waitHealthy(app);
    return { ...p, ok, ...(ok ? {} : { err: notHealthy(app) }), built: true };
  }

  async function deploy(app: App, o: { sha?: string; by: string; allowStateful?: boolean }): Promise<Result> {
    if (app.stateful && !o.allowStateful) throw new Error(`${app.name} is stateful: deploy needs the owner's approval ("deploy ${app.name}" in chat)`);
    return exclusive(app, async () => {
      const prev = usableGood(d.store.goodDeploys(app.name));
      const next = await apply(app, o.sha);
      // A build the box failed before anything started: recorded as the commit's build_failed, the running app left as it is.
      if (next.untouched) {
        const r: Result = { sha: next.sha, status: "build_failed", images: next.images };
        await record(app, r, o.by, `${next.err ?? "the build failed"}; ${NOTHING_STARTED}`);
        return r;
      }
      // Healthy is not enough: the light checks (a page that renders styled, an agent API that answers) must pass too. A
      // deploy that ran but wasn't healthy carries the health finding too, so its caller sees the class, not only the status.
      const checks = next.built ? await verify(app, next.ok, next.declared) : undefined;
      if (next.ok && checks && failed(checks).length) Object.assign(next, { ok: false, err: summary(checks) });
      // The app is up but the platform couldn't run the identity gate: that is no failure of the commit and no pass either.
      const gate = next.ok ? identityFault(checks?.find((c) => c.probe === "identity")) : undefined;
      if (next.ok && gate) {
        // Fail closed: an unverified revision doesn't stay up. Withholding its edge routes is not enough, since an app that
        // `connects` here reaches it on the shared network and a Service still selects it. Stop it, and — when a previous
        // deploy exists — bring it back and *probe it now*: a historical `gate` bit says nothing about the containers a
        // rebuild just started (a floating base image can change). Only a fresh pass is served; otherwise everything stays
        // stopped and the routes withheld. Either way the attempt is recorded `unknown`: the platform's fault, not the
        // commit's, so no incident — and a failed teardown is carried, so the reconcile opens one for what may still run.
        // Withhold and stop the unverified revision *before* rebuilding (a rebuild takes minutes): until something verified
        // runs again, nothing is served and nothing unverified is reachable on the shared network.
        if (d.store.withhold(app.name, GATE_PENDING)) await d.expose?.(app).catch(() => {});
        const down = await halt(app);
        const back = prev ? await apply(app, prev.sha).catch(() => undefined) : undefined;
        let backId: ProbeResult | undefined;
        if (back?.built && back.ok) {
          backId = await identity(app);
          // A restore that answers without sign-in (or only with errors) is unsafe: stop it, and never target it again.
          const unsafe = await stopUnsafeTarget(app, backId, d.store.goodDeploys(app.name), prev!.sha, ` (found when ${next.sha.slice(0, 8)}'s probe faulted)`);
          if (unsafe) backId = undefined;
        }
        const restored = !!backId && !identityFault(backId) && !hardIdentity(backId).length;
        const r: Result = { sha: next.sha, status: "unknown", images: next.images, checks, ...(restored ? { previous: prev!.sha } : {}) };
        if (!restored) {
          // A failed `down` may have left the unverified revision serving, and the restore may have started containers
          // behind it (or replaced only some, even when its `up` failed): tear down again after the restore regardless of
          // the first teardown's result, so nothing unverified is left running and reachable on the shared network.
          const left = down || back ? await halt(app) : undefined;
          if (left) r.stopped = left;
        } else {
          // The restored revision just passed a fresh probe: record it healthy for what runs, so `running` names it, the hold
          // an earlier fault left lifts, and the edge serves it again.
          // `record` lifts an existing hold (a healthy record proves what runs) and re-reads the edge.
          await record(app, { sha: prev!.sha, status: "healthy", images: back!.images }, "platform-fault-restore", `the identity probe could not run for ${next.sha.slice(0, 8)}; the restored revision passed it`);
        }
        await record(app, r, o.by, `platform fault: ${gate.what}; ${restored ? `restored ${prev!.sha.slice(0, 8)} and probed it again, which passed` : `stopped (nothing verified to restore${r.stopped ? `; ${r.stopped}` : ""}), routes withheld until a deploy is recorded healthy`}`);
        return r;
      }
      if (next.ok) {
        const r: Result = { sha: next.sha, status: "healthy", images: next.images, checks };
        const id = await record(app, r, o.by, summary(checks!));
        // ignore: the post-deploy hook is best effort; the deploy is already recorded
        await d.deployed?.(app, { id, sha: r.sha }).catch(() => {});
        // Redeploying the commit a failed deploy rolled back to is not the fix: that incident waits for another commit.
        if (!(next.sha === prev?.sha && d.store.openIncident(app.name)?.kind === "deploy_failed")) d.store.closeIncident(app.name);
        await d.expose?.(app);
        return r;
      }
      if (!prev) {
        // First deploy: nothing to roll back to. Stop it, don't loop.
        const left = await halt(app);
        const r: Result = { sha: next.sha, status: next.built ? "failed" : "build_failed", images: next.images, ...(checks ? { checks } : {}), ...(left ? { stopped: left } : {}) };
        await record(app, r, o.by, `${next.err ?? `health check failed within ${app.health.grace_sec}s`}; ${left ?? "stopped (no previous good deploy)"}`);
        return r;
      }
      const back = await apply(app, prev.sha).catch((e) => new Error(String((e as Error)?.message ?? e)));
      if (back instanceof Error || !back.built) {
        // The rollback target can't even start (a missing secret, a policy it no longer passes): stop the failed commit, don't leave it serving.
        // A failed `up` may have replaced only some containers, so nothing running is known to be the previous commit: stop it all. No `previous`: nothing was rolled back to.
        const left = await halt(app);
        const r: Result = { sha: next.sha, status: next.built ? "failed" : "build_failed", images: next.images, ...(checks ? { checks } : {}), ...(left ? { stopped: left } : {}) };
        await record(app, r, o.by, `${next.err ?? "health check failed"}; rollback to ${prev.sha.slice(0, 8)} could not start: ${(back instanceof Error ? back.message : back.err ?? "").slice(0, 200)}; ${left ?? "stopped"}`);
        return r;
      }
      // The rollback target was healthy before: health alone decides it (its pages may predate a newer check), but it is
      // probed too before it is called rolled back: one deployed before the gate may answer without sign-in as well. A
      // target that answered without sign-in, or only with errors, is stopped and never a rollback target again. A probe
      // that could not run at all proves nothing about the target, so nothing that passed health is torn down for it: the
      // attempt fails, the target stays up, and the next attempt probes it again.
      const open = back.ok ? await identity(app) : undefined;
      const unconfirmed = unconfirmedIdentity(open);
      const faulted = identityFault(open);
      const foundOpen = await stopUnsafeTarget(app, open, d.store.goodDeploys(app.name), prev.sha, ` (found when ${next.sha.slice(0, 8)} was refused)`);
      // A faulted probe proves nothing about the target either, and an unverified revision may not run: like a target found
      // open, stop it rather than leave it reachable on the shared network. Its routes stay withheld meanwhile, since
      // nothing now serving is verified (a confirmed stop clears the running row, so the edge serves nothing either way).
      const faulting = !!faulted && back.ok && !foundOpen;
      // Withdraw the routes *before* waiting on the teardown: a stop takes the app's grace period, and until then the
      // existing route would still reach the unverified replacement.
      if (faulting && d.store.withhold(app.name, GATE_PENDING)) await d.expose?.(app).catch(() => {});
      const faultStopped = faulting ? await halt(app) : undefined;
      const stopped = foundOpen ?? faultStopped;
      const accepted = back.ok && !stopped && !unconfirmed && !faulted;
      // A commit whose `up` failed never got running: `build_failed` says the build or host failed, so the loop tries it again.
      // Anything that ran and then failed is the commit's own, and is never retried.
      const r: Result = { sha: next.sha, status: !next.built ? "build_failed" : accepted ? "rolled_back" : "failed", images: next.images, ...(accepted || foundOpen ? { previous: prev.sha } : {}), ...(checks ? { checks } : {}), ...(stopped ? { stopped } : {}) };
      const after = foundOpen ? `${foundOpen} (as does the rollback target ${prev.sha.slice(0, 8)})` : faulted ? `rollback target ${prev.sha.slice(0, 8)} could not be verified (the platform's probe couldn't run); stopped` : unconfirmed ? `rollback target ${prev.sha.slice(0, 8)} could not confirm its identity; left running, the next attempt probes it again` : back.ok ? `rolled back to ${prev.sha.slice(0, 8)}` : `rollback to ${prev.sha.slice(0, 8)} also unhealthy`;
      await record(app, r, o.by, stopped ? `${after}; ${next.err ?? ""}` : `${next.err ?? "health check failed"}; ${after}; ${NOTE}`);
      if (accepted) await record(app, { sha: back.sha, status: "healthy", images: back.images }, "auto-rollback");
      return r;
    });
  }

  /**
   * The apps node's login flipped (loops.ts): the commit the app already runs, deployed again so its anonymous setting
   * (AIDENHQ_ANONYMOUS) follows the node. Same commit and data, so no owner decision, stateful apps included. Under the lock it
   * runs only when `sha` is what runs now (store.running), and a failure never applies another commit. The app's routes stay
   * withheld from the start until this is recorded healthy: an unverified anonymous setting is never served.
   */
  async function redeploy(app: App, o: { sha: string; by: string }): Promise<Result> {
    return exclusive(app, async () => {
      const running = d.store.running(app.name);
      if (!o.sha || running !== o.sha) throw new Error(`${app.name} runs ${running?.slice(0, 8) ?? "nothing"}, not ${o.sha.slice(0, 8)}`);
      // Every attempt re-reads the edge (a retry too): the hold, not an earlier sync, is what closes the routes.
      d.store.withhold(app.name, ANONYMOUS_PENDING);
      await d.expose?.(app).catch(() => {});
      const next = await apply(app, o.sha);
      const checks = next.built ? await verify(app, next.ok, next.declared) : undefined;
      if (next.ok && checks && failed(checks).length) Object.assign(next, { ok: false, err: summary(checks) });
      // A gate that couldn't run means nothing verified the new anonymous setting: fail closed like a deploy (the same
      // commit is not trusted, since the configuration it runs changed), stop it, and keep the route hold. Next tick neither
      // re-raises nor loops on it (`unknown` is settled); a real deploy probes again.
      const gate = next.ok ? identityFault(checks?.find((c) => c.probe === "identity")) : undefined;
      const left = gate ? await halt(app) : undefined;
      const r: Result = { sha: next.sha, status: gate ? "unknown" : next.ok ? "healthy" : next.built ? "failed" : "build_failed", images: next.images, ...(checks ? { checks } : {}), ...(left ? { stopped: left } : {}) };
      // What is up now, in words generated here: a failed `up` may have left some of the old containers running.
      const up = next.ok ? "" : `; containers: ${(await containers(app).catch(() => [])).map((c) => `${String(c.Service).replace(/[^\w.-]/g, "").slice(0, 30)} ${String(c.State).replace(/\W/g, "").slice(0, 15)}`).join(", ") || "none"}; routes withheld`;
      await record(app, r, o.by, `${SAME_COMMIT}; ${gate ? `platform fault: ${gate.what}; stopped${left ? ` (${left})` : ""}, routes stay withheld until a deploy is healthy` : next.ok ? summary(checks!) : (next.err ?? "not healthy")}${up}`);
      return r;
    });
  }

  /** Redeploys the previous good commit (code only). */
  async function rollback(app: App, o: { by: string }): Promise<Result> {
    if (app.stateful) throw new Error(`${app.name} is stateful: rollback needs the owner's approval`);
    return exclusive(app, async () => {
      const good = d.store.goodDeploys(app.name);
      const prev = rollbackTarget(good);
      if (!prev) throw new Error(`no previous good deploy of ${app.name} to roll back to`);
      const back = await apply(app, prev.sha);
      if (back.untouched) {
        const r: Result = { sha: back.sha, status: "build_failed", images: back.images };
        await record(app, r, o.by, `rollback could not build: ${back.err ?? ""}; ${NOTHING_STARTED}`);
        return r;
      }
      // A failed `up` may have replaced only some containers: stop it all, as the deploy path does.
      if (!back.built) {
        const left = await halt(app);
        // A partial rollback whose down failed leaves nothing provably running: no running revision and no `previous`.
        if (left) d.store.clearRunning(app.name);
        const r: Result = left
          ? { sha: back.sha, status: "build_failed", images: back.images, stopped: left }
          : { sha: back.sha, status: "build_failed", images: back.images, previous: good[0]!.sha, stopped: "stopped" };
        await record(app, r, o.by, `rollback could not start: ${back.err ?? ""}; ${r.stopped}`);
        return r;
      }
      // Health sets its status, as for the auto-rollback, except after an answer without sign-in: that target is stopped and
      // never a rollback target again. The checks' findings are reported with it.
      const checks = await verify(app, back.ok, back.declared);
      const id = checks.find((c) => c.probe === "identity");
      const foundOpen = back.ok ? await stopUnsafeTarget(app, id, good, prev.sha, "") : undefined;
      // As for the auto-rollback: a probe that could not run fails this attempt only, and the next one probes the target
      // again; nothing that passed health is torn down for it. A platform fault is the same nothing-proven case.
      const faulted = back.ok ? identityFault(id) : undefined;
      const unconfirmed = back.ok && unconfirmedIdentity(id);
      const stopped = foundOpen;
      // A faulted probe is neither a pass nor a failure of the target: status `unknown`. An unverified revision may not run,
      // so the target is stopped (fail closed) rather than left reachable behind a withheld edge.
      // A faulted target is stopped: `halt` returns undefined when the stop is confirmed (nothing remains reachable) and
      // the teardown-failure text when it isn't (its routes are withheld instead). `down` records the target as down either way.
      const faulting = !!faulted && back.ok && !stopped;
      // Withdraw the routes *before* the teardown, as the auto-rollback does: a graceful stop takes time, and until it
      // finishes the existing route would still reach the unverified target.
      if (faulting && d.store.withhold(app.name, GATE_PENDING)) await d.expose?.(app).catch(() => {});
      const faultLeft = faulting ? await halt(app) : undefined;
      // The target could not be verified: it is stopped, and recorded `unknown` — never `failed` for a fault, since healthy
      // history behind it would make the health loop probe an app this code deliberately stopped. The teardown failure, when
      // the stop itself failed, is carried so the reconcile pages it.
      const status: Result["status"] = back.ok && !unconfirmed ? (faulted ? "unknown" : stopped ? "failed" : "healthy") : "failed";
      const note = stopped ?? (faulting ? faultLeft : undefined);
      const r: Result = { sha: back.sha, status, images: back.images, previous: good[0]!.sha, checks, ...(note ? { stopped: note } : {}) };
      await record(app, r, o.by, `rollback; ${[summary(checks), ...(stopped ? [stopped] : []), ...(faulted ? [`platform fault: ${faulted.what}; the target could not be verified and was ${faulting ? (faultLeft ? `left running (${faultLeft})` : "stopped") : "left running, its routes withheld"}`] : []), NOTE].filter(Boolean).join("; ")}`);
      return r;
    });
  }

  async function restart(app: App): Promise<{ healthy: boolean }> {
    return exclusive(app, async () => {
      await rt.restart(app);
      return { healthy: await waitHealthy(app) };
    });
  }

  const deployed = (app: App) => existsSync(sandboxed(app)) && !!d.store.lastDeploy(app.name);
  const composeOf = (app: App): ComposeJson => JSON.parse(readFileSync(sandboxed(app), "utf8")) as ComposeJson;

  async function logs(app: App, o: { tail?: number; service?: string }): Promise<string> {
    if (!deployed(app)) throw new Error(`${app.name} is not deployed`);
    return (await rt.logs(app, o.tail ?? 200, o.service)).slice(-20_000);
  }

  async function stats(app: App): Promise<{ cpu_pct: number; mem_bytes: number; mem_limit_bytes: number } | undefined> {
    if (!deployed(app)) return undefined;
    return rt.stats(app);
  }

  async function containers(app: App): Promise<any[]> {
    return rt.containers(app);
  }

  /** Container-level health of the running project, for the probe when the app has no health url. */
  async function containersHealthy(app: App): Promise<boolean> {
    const rows = await containers(app);
    return rows.length > 0 && rows.every((r) => r.State === "running" && (!r.Health || r.Health === "healthy"));
  }

  /** A short description generated here (never app output) of a container that isn't running, if any. */
  async function exitedContainer(app: App): Promise<string | undefined> {
    const r = (await containers(app).catch(() => [])).find((c) => c.State !== "running");
    return r && `container ${String(r.Service).replace(/[^\w.-]/g, "").slice(0, 30)} ${String(r.State).replace(/\W/g, "").slice(0, 15)} code ${Number(r.ExitCode) || 0}`;
  }

  /** Stops running app-<name> projects no longer in the registry (volumes kept). Previews are previews.ts's to remove. */
  async function reap(registered: Set<string>): Promise<void> {
    for (const name of await rt.apps()) {
      if (!registered.has(name) && !PREVIEW_NAME.test(name) && existsSync(sandboxed({ name } as App))) await rt.down({ name, host: "local" } as App);
    }
  }

  /**
   * A pull request's preview (previews.ts) at `sha`: prepare + up + health + the identity gate, recorded under the preview's
   * own name. No rollback, incident or other checks: nothing waits on a preview. One that doesn't come up healthy is stopped (its volumes kept
   * until remove).
   */
  async function preview(app: App, sha: string): Promise<{ sha: string; ok: boolean; why?: string; stopped?: string; fault?: string }> {
    if (!app.preview) throw new Error(`${app.name} is not a preview`);
    return exclusive(app, async () => {
      const next = await apply(app, sha);
      // A preview is served too (the gate, the apps node): it passes the identity gate like a deploy.
      const id = next.ok ? await identity(app) : undefined;
      const gate = identityFault(id);
      if (gate) Object.assign(next, { ok: false, err: `the identity gate couldn't be checked (${gate.what})` });
      if (id && !id.ok && !gate) Object.assign(next, { ok: false, err: summary([id]) });
      const why = next.ok ? undefined : gate ? gate.what : id && !id.ok ? id.findings[0]!.what : !next.built ? "it didn't build or start" : next.err ?? "it wasn't healthy";
      // A gate fault is not the revision's: the preview is stopped like any unhealthy one, but the row says `unknown` so the
      // preview loop tries the same head again once the platform recovers (a `failed` row for this head is never retried).
      const left = next.ok ? undefined : await halt(app);
      await record(app, { sha: next.sha, status: next.ok ? "healthy" : gate ? "unknown" : "failed", images: next.images }, `preview of #${app.preview!.pr}`, [next.err, left].filter(Boolean).join("; "));
      return { sha: next.sha, ok: next.ok, ...(why || left ? { why: [why, left].filter(Boolean).join("; ") } : {}), ...(left ? { stopped: left } : {}), ...(gate ? { fault: gate.what } : {}) };
    });
  }

  /** Removes a preview entirely: containers, volumes, the images it built, and its platform dir (checkout, compose). */
  async function remove(app: App): Promise<void> {
    if (!PREVIEW_NAME.test(app.name)) throw new Error(`${app.name} is not a preview`);
    return exclusive(app, async () => {
      if (existsSync(sandboxed(app))) await rt.down(app, { purge: true });
      rmSync(dir(app), { recursive: true, force: true });
      d.store.clearRunning(app.name);
    });
  }

  /** The running app's compose services. */
  const services = (app: App): string[] => {
    if (!deployed(app)) throw new Error(`${app.name} is not deployed`);
    return Object.keys(composeOf(app).services ?? {});
  };

  /** `npm run <script>` once in the running service (an approved app_run), never alongside a deploy. Output is untrusted. */
  async function run(app: App, o: { script: string; service: string; sha: string; timeoutMs: number }): Promise<{ ok: boolean; timed_out: boolean; output: string }> {
    return exclusive(app, async () => {
      const running = d.store.running(app.name);
      if (running !== o.sha) throw new Error(`${app.name} now runs ${running?.slice(0, 8) ?? "nothing"}, not the approved ${o.sha.slice(0, 8)}: ask for the run again`);
      const service = pickService(services(app), o.service);
      try {
        return { ok: true, timed_out: false, output: (await rt.run(app, service, o.script, o.timeoutMs, o.sha)).slice(-8000) };
      } catch (e: any) {
        return { ok: false, timed_out: Boolean(e.killed), output: `${e.stdout ?? ""}\n${e.message}`.slice(-8000) };
      }
    });
  }

  /**
   * app_check: a live probe now, then the same checks on the running app, with the running commit's declared paths. The health
   * result carries `probe_ms` (this probe's duration) and `live: true`, so it can't be read as a deploy's stored grace wait.
   */
  async function check(app: App, declared: Declared): Promise<ProbeResult[]> {
    if (!deployed(app)) throw new Error(`${app.name} is not deployed`);
    if (locks.has(app.name)) throw new Error(`deploy in progress for ${app.name}`);
    const live = await d.probe(app).catch(() => ({ ok: false, ms: 0 }));
    const out = await verify(app, live.ok, declared, live);
    return out.map((r) => (r.probe === "health" ? { ...r, probe_ms: live.ms, live: true } : r));
  }

  /** Shutdown: takes no new deploys, rollbacks, previews or runs, and resolves once the ones in flight are done (or after maxMs). */
  async function drain(maxMs: number): Promise<number> {
    draining = true;
    const deadline = now() + maxMs;
    while (locks.size && now() < deadline) await sleep(1000);
    return locks.size;
  }

  /** Each service's config hash in the deployed compose (what compose stamps on its containers as com.docker.compose.config-hash). */
  const hashes = async (app: App): Promise<Record<string, string>> =>
    Object.fromEntries((await docker(app, ["compose", "-p", project(app), "-f", sandboxed(app), "config", "--hash", "*"])).split("\n").map((l) => l.trim().split(/\s+/)).filter((x) => x.length === 2));

  return { runtime: rt, drain, draining: () => draining, preview, hashes, remove, check, run, services, deployed, compose: composeOf, deploy, redeploy, rollback, reap, restart, logs, stats, containersHealthy, exitedContainer, identity, locked: (app: App) => locks.has(app.name) };
}
export type Engine = ReturnType<typeof createEngine>;

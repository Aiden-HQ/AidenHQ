// `aidenhq-updater install` (plan p7 Task 6): a fresh host becomes a running, verified AidenHQ, and a rerun converges: the same
// release only re-verifies, a newer one takes the upgrade path with the owner's authority, another mode switches. Every step is a
// Host or Setup call, so the whole sequence is tested with fakes. No URL is printed that was not verified on its real route.
import { type CoreManifest, type UpdaterState, runningOf, settled } from "./decide.ts";
import { type Exposure } from "./compose.ts";
import { chooseDefault, type HostFacts, type Switch } from "./exposure.ts";
import { Refused } from "./manifest.ts";
import { Restart, SelfUpdated, repair, resume, runUpgrade, type Host } from "./run.ts";
import { CommandFailed } from "./host.ts";
import type { StateStore } from "./state.ts";
import { closeSync, openSync, writeSync } from "node:fs";
import { errText } from "../kinds/index.ts";

export type Mode = Exposure["mode"];
/** `exposure` is `auto` when unset (the installer script passes it that way): a rerun keeps the stored mode, a first install picks the default. */
export type InstallFlags = { exposure: "auto" | Mode; domain?: string; oneClick: boolean; setupTokenHash?: string; dryRun: boolean; ownerEmail?: string; ownerName?: string; uninstall: boolean; release?: string };

export type InstallDeps = {
  say(line: string): void;
  /** Output goes to a person's terminal: the only place the master key is ever written out. */
  tty: boolean;
  store: StateStore;
  host: Host & { bootstrap(release: CoreManifest): Promise<void> };
  /** The verified manifest for the named release, or the stable channel's newest. */
  manifest(release: string | undefined, o: { selfUpdate: boolean }): Promise<{ manifest: CoreManifest; sha256: string }>;
  setup: {
    packages(): Promise<string>;
    dirs(): void;
    unit(start: boolean): Promise<void>;
    removeUnit(): Promise<void>;
  };
  /** Registers runsc and writes Docker's caps. */
  daemon(runscPath: string): Promise<void>;
  /** postgres.env, kernel.env, the master key and the secrets made before the database: each created once, never replaced. Returns
   * the master key when this call made it, and where it lives. */
  seed(o: { firstRun: boolean }): Promise<{ key: string; file: string } | null>;
  exposure: {
    read(): Exposure;
    facts(): Promise<HostFacts>;
    resolve(mode: string, domain: string | undefined): Promise<Exposure>;
    switch(previous: Exposure, next: Exposure): Promise<Switch>;
    /** Verifies the route of the exposure that is live; the URL is the only one safe to print. */
    verify(e: Exposure): Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>;
  };
  /** `aidenhq <args>` inside the kernel container; returns its output. */
  kernel(args: string[]): Promise<string>;
  /** `docker compose down` for this install (data kept). */
  down(): Promise<void>;
  /** The `ssh -N -L 3121:…` command a laptop runs to reach a local-only board, naming this host by an address that works. */
  sshTunnel(): Promise<string>;
  /** Where a failed install appends the step's untruncated output (default INSTALL_LOG); tests point it at a temp dir. */
  logFile?: string;
};

const STEPS = ["host packages", "directories and keys", "release", "route", "setup link"];
/** The step install() is in, so a failure names it: a step from STEPS, or the work before the first or outside them. */
type Track = { enter(n: number): void; at(label: string): void; name(): string };
/** The work before the first step: the release is fetched and verified, then the host is inspected. */
const BEFORE = "fetching the release";
const progress = (say: InstallDeps["say"], n: number) => say(`AIDENHQ_PROGRESS=${n + 1}/${STEPS.length} ${Math.round(((n + 1) / STEPS.length) * 100)}% ${STEPS[n]}`);

/** The master key, said once at install: what it is, where it lives and what is lost without it. */
function masterKeyLines(made: { key: string; file: string }, shown: boolean): string[] {
  const why = "It encrypts every secret this install stores (connections, sign-ins, pasted keys). A backup is the database dump plus this key: without the key, a restored database's secrets cannot be read and every connection has to be made again.";
  if (!shown) return [`Master key: ${made.file}. ${why} Copy it into your password manager: sudo cat ${made.file}`];
  return ["", "Your master key (shown only now; save it in your password manager):", "", `  ${made.key}`, "", why, `It is kept at ${made.file}.`, ""];
}

/** Where a failed install keeps the failing step's untruncated output (the design's path; the legacy installer logs there too). */
export const INSTALL_LOG = "/var/log/aidenhq-install.log";

/** Append to the install log, creating it `0600` like the legacy installer. Returns the write's error text, or null when it landed. */
export function appendInstallLog(text: string, path = INSTALL_LOG): string | null {
  try {
    const fd = openSync(path, "a", 0o600);
    try {
      writeSync(fd, text.endsWith("\n") ? text : `${text}\n`);
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (e) {
    return errText(e);
  }
}

const failureDetail = (e: unknown): string =>
  e instanceof Error && "detail" in e && typeof e.detail === "function" ? String(e.detail()) : errText(e);

/** The same host, noting each failed command's whole output before the state machine keeps only its one-line message. */
function captured(host: InstallDeps["host"], detail: string[]): InstallDeps["host"] {
  const note = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (e instanceof CommandFailed) detail.push(e.detail());
      throw e;
    }
  };
  return {
    ...host,
    pull: (images) => note(host.pull(images)),
    stop: () => note(host.stop()),
    dump: (of) => note(host.dump(of)),
    restoreDump: () => note(host.restoreDump()),
    quiesce: (o) => note(host.quiesce(o)),
    resumeApps: () => note(host.resumeApps()),
    dbReady: (timeoutMs) => note(host.dbReady(timeoutMs)),
    restoreEnded: () => note(host.restoreEnded()),
    heldChecks: (release, force) => note(host.heldChecks(release, force)),
    migrate: (image) => note(host.migrate(image)),
    migrationEnded: () => note(host.migrationEnded()),
    installedSchema: () => note(host.installedSchema()),
    up: (release, o) => note(host.up(release, o)),
    prepared: (timeoutMs) => note(host.prepared(timeoutMs)),
    open: (release) => note(host.open(release)),
    ready: (timeoutMs) => note(host.ready(timeoutMs)),
    verifyRoute: () => note(host.verifyRoute()),
    disk: () => note(host.disk()),
    dbBytes: () => note(host.dbBytes()),
    missingImageBytes: (images) => note(host.missingImageBytes(images)),
    prune: (keep, o) => note(host.prune(keep, o)),
    capBuildCache: () => note(host.capBuildCache()),
    selfDigest: () => note(host.selfDigest()),
    selfReplace: (release, sha256) => note(host.selfReplace(release, sha256)),
    bootstrap: (release) => note(host.bootstrap(release)),
  };
}

/** Returns the process exit code. An unexpected failure prints one line (the step, the cause and the log) and exits 1. */
export async function install(d: InstallDeps, f: InstallFlags): Promise<number> {
  let step = BEFORE;
  const track: Track = {
    enter(n) {
      step = STEPS[n] ?? step;
      progress(d.say, n);
    },
    at(label) {
      step = label;
    },
    name: () => step,
  };
  try {
    return await installSteps(d, f, track);
  } catch (e) {
    if (e instanceof Refused) {
      d.say(`install refused: ${e.message}`);
      return 1;
    }
    if (e instanceof Restart || e instanceof SelfUpdated) throw e;
    const path = d.logFile ?? INSTALL_LOG;
    const logged = appendInstallLog(`${new Date().toISOString()} ${step}: ${failureDetail(e)}`, path);
    const where = logged === null ? path : `${path} (could not write it: ${logged})`;
    const line = errText(e).replace(/\s+/g, " ").trim();
    d.say(`install failed at ${step}: ${line} (full output in ${where})`);
    return 1;
  }
}

async function installSteps(d: InstallDeps, f: InstallFlags, track: Track): Promise<number> {
  if (f.uninstall && f.dryRun) {
    d.say("dry run: would stop AidenHQ's containers and remove the updater service; nothing changed");
    return 0;
  }
  if (f.uninstall) {
    track.at("the uninstall");
    await d.down();
    await d.setup.removeUnit();
    d.say("AidenHQ is stopped and its service removed; your data and vault are kept under /var/lib/aidenhq.");
    return 0;
  }
  // A one-click caller holds the raw token: without its hash the link could never be redeemed, so nothing starts.
  if (f.oneClick && !/^[0-9a-f]{64}$/.test(f.setupTokenHash ?? "")) {
    d.say("install refused: --one-click needs --setup-token-hash <sha256 hex of the setup token>");
    return 1;
  }
  const { manifest, sha256 } = await d.manifest(f.release, { selfUpdate: !f.dryRun });
  if (f.dryRun) {
    d.say(`dry run: would install ${manifest.release} (kernel ${manifest.kernel.slice(0, 12)}) with exposure ${f.exposure}; nothing changed`);
    return 0;
  }
  const before = await d.store.read();
  const fresh = before === null;

  track.enter(0);
  if (fresh) await d.daemon(await d.setup.packages());
  track.enter(1);
  d.setup.dirs();
  const made = await d.seed({ firstRun: false });
  // Shown once, the moment it exists (a later failed step and its rerun never show it again). A one-click install has no person at
  // its terminal and its output is kept in the cloud's logs: there only where it is.
  if (made) for (const line of masterKeyLines(made, d.tty && !f.oneClick)) d.say(line);

  track.enter(2);
  const detail: string[] = [];
  const host = captured(d.host, detail);
  // An unfinished run (the updater replaced itself and was restarted by hand, a kill) carries on from its recorded phase first.
  if (before && !settled(before)) await resume(host, d.store);
  // A rollback that failed hard is repaired by this very command (the message a refused run gives): its failed step runs again first.
  if (before?.phase === "failed_hard") await repair(host, d.store);
  const now = await d.store.read();
  const running = now && settled(now) ? runningOf(now) : null;
  // No release runs here once any unfinished run is settled (a first install that rolled back to its empty database): the vault
  // may hold no `auth_secret`, so its file is written again for this attempt to take in.
  if (!running) await d.seed({ firstRun: true });
  // The same release only re-verifies, once its services answer; a host whose containers are gone (an uninstall kept the record) is
  // brought up again by the same run, forced. A release left in `failed_forward` is run again even when it answers: only a run
  // that ends `good` clears that phase.
  const same = running?.release === manifest.release;
  const up = same && now?.phase !== "failed_forward" ? await host.ready(10_000).then(() => true, () => false) : false;
  if (!same || !up) {
    await host.bootstrap(manifest);
    let end: UpdaterState;
    try {
      end = await runUpgrade(host, d.store, manifest, { origin: "install", manifestSha256: sha256, force: same });
    } catch (e) {
      if (e instanceof Refused) {
        d.say(`install refused: ${e.message}`);
        return 1;
      }
      throw e;
    }
    if (end.phase !== "good") {
      const reason = end.why ?? "no reason recorded";
      // The state machine records the failure instead of throwing it: its log gets the step and the reason, as a throw's would.
      const path = d.logFile ?? INSTALL_LOG;
      const full = detail.length ? `\n${detail.join("\n")}` : "";
      const logged = appendInstallLog(`${new Date().toISOString()} ${track.name()}: the upgrade to ${manifest.release} failed (${end.phase}): ${reason}${full}`, path);
      const where = logged === null ? path : `${path} (could not write it: ${logged})`;
      track.at(`the release step (the upgrade ended ${end.phase})`);
      d.say(`install did not finish (${end.phase}): ${reason} (full output in ${where})`);
      return 1;
    }
  }
  await d.setup.unit(true);

  track.enter(3);
  const current = d.exposure.read();
  // Unset (`auto`) picks the default only for an install that never finished; a rerun keeps the stored mode (a board someone put on
  // local never opens to the internet unasked). Only an explicit mode switches it.
  // An install that never had a release running (a first run, or one cut short before its first `good`); an unfinished upgrade of
  // an existing install is not one.
  const first = before === null || (before.from === null && before.phase !== "good");
  const mode = f.exposure !== "auto" ? f.exposure : first ? chooseDefault(await d.exposure.facts()) : current.mode;
  let live = current;
  let failed: string | undefined;
  // A switch that failed and could not put the previous mode back either (switchExposure's own recovery): only then, or on a first
  // install, does the board fall back to local.
  let unrestored = false;
  if (mode !== current.mode || f.domain !== undefined) {
    try {
      const next = await d.exposure.resolve(mode, f.domain);
      const r = await d.exposure.switch(current, next);
      if (r.ok) live = next;
      else {
        failed = r.hop;
        unrestored = !r.restored;
      }
    } catch (e) {
      failed = errText(e);
    }
  }
  // A probe that throws is a route that did not verify.
  const checked = (e: Exposure) => d.exposure.verify(e).catch((err: unknown) => ({ ok: false as const, hop: errText(err) }));
  let route = await checked(live);
  if (!route.ok && !failed) failed = route.hop;
  if (failed) {
    d.say(`${mode} could not be verified: ${failed}`);
    // Never quiet: whatever the route step ends with is an alert in `aidenhq-updater status` and on the board, said once the board's route is known.
    const told = (text: string) => d.store.alert(`${manifest.release}:install:${Date.now()}:route`, text);
    if (f.oneClick) {
      await told(`${mode} could not be set up (${failed}): the install stopped without a fallback. Run the installer again to retry.`);
      return 1;
    }
    const retry = `Run the installer again with --exposure ${mode}${f.domain ? ` --domain ${f.domain}` : ""} to retry.`;
    // A rerun keeps the configured exposure: a route that fails here (a certificate, DNS or a tunnel) is said with its hop and the
    // installer exits non-zero, never moving an existing board to local. Only a first install, or a switch whose previous mode could
    // not be restored, falls back to local (switched to and verified, never assumed).
    if (!route.ok && !first && !unrestored) {
      await told(`${mode} did not verify (${failed}): the board keeps its ${live.mode} address. ${retry}`);
      d.say(`the board keeps its ${live.mode} address; fix the failed hop and run the installer again`);
      return 1;
    }
    if (!route.ok) {
      const home: Exposure = { mode: "local", lan: false };
      const r = await d.exposure.switch(live, home).catch((e: unknown) => ({ ok: false as const, hop: errText(e) }));
      if (!r.ok) {
        d.say(`putting the board back on local failed too (${r.hop}): run the installer again to repair access`);
        await told(`${mode} could not be set up (${failed}), and the board could not be put back on local (${r.hop}): run the installer again to repair access.`);
        return 1;
      }
      live = home;
      route = await checked(live);
    }
    await told(`${mode} could not be set up (${failed}): ${route.ok ? `the board is on ${live.mode === "local" ? "local only (reach it over an SSH tunnel)" : live.mode}. ${retry}` : `and no route could be verified (${route.hop}): run the installer again to repair access.`}`);
  }
  if (!route.ok) {
    d.say(`no route could be verified: ${route.hop}`);
    return 1;
  }
  const url = route.url;

  track.enter(4);
  const args = ["setup-link", ...(f.oneClick && f.setupTokenHash ? ["--hash", f.setupTokenHash] : []), ...(f.ownerEmail ? ["--email", f.ownerEmail] : []), ...(f.ownerName ? ["--name", f.ownerName] : [])];
  const out = (await d.kernel(args)).trim().split("\n").pop() ?? "";
  // A loopback-only board's link is a localhost address: it opens on a laptop only through the tunnel, so the person is told so in words
  // before the machine lines (legacy setup's ending), or the link they open answers nothing.
  const tunnel = live.mode === "local" && !live.lan ? await d.sshTunnel() : undefined;
  if (tunnel) {
    d.say("The board listens on this server only. On your laptop, open this tunnel first and leave it running (use the address you reach this server at, if it is another):");
    d.say(`  ${tunnel}`);
    if (!f.oneClick) d.say(`Then open the setup link on the laptop (it works once): ${url}${out}`);
  }
  d.say(`AIDENHQ_EXPOSURE=${live.mode}`);
  d.say(`AIDENHQ_BOARD_URL=${url}`);
  if (f.oneClick) d.say("AIDENHQ_SETUP_PRESET=ok");
  else d.say(`AIDENHQ_SETUP_URL=${url}${out}`);
  if (tunnel) d.say(`AIDENHQ_SSH_TUNNEL=${tunnel}`);
  return 0;
}

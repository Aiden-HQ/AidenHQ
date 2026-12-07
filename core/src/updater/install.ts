// `aidenhq-updater install` (plan p7 Task 6): a fresh host becomes a running, verified AidenHQ, and a rerun converges: the same
// release only re-verifies, a newer one takes the upgrade path with the owner's authority, another mode switches. Every step is a
// Host or Setup call, so the whole sequence is tested with fakes. No URL is printed that was not verified on its real route.
import { type CoreManifest, type UpdaterState, runningOf, settled } from "./decide.ts";
import { type Exposure } from "./compose.ts";
import { chooseDefault, type HostFacts, type Switch } from "./exposure.ts";
import { Refused } from "./manifest.ts";
import { repair, resume, runUpgrade, type Host } from "./run.ts";
import type { StateStore } from "./state.ts";
import { errText } from "../kinds/index.ts";

export type Mode = Exposure["mode"];
export type InstallFlags = { exposure: "auto" | Mode; domain?: string; oneClick: boolean; setupTokenHash?: string; dryRun: boolean; ownerEmail?: string; ownerName?: string; uninstall: boolean; release?: string };

export type InstallDeps = {
  say(line: string): void;
  store: StateStore;
  host: Host & { bootstrap(release: CoreManifest): Promise<void> };
  /** The verified manifest for the named release, or the newest graduated one. */
  manifest(release: string | undefined, o: { selfUpdate: boolean }): Promise<{ manifest: CoreManifest; sha256: string }>;
  setup: {
    packages(): Promise<string>;
    dirs(): void;
    vault(): Promise<unknown>;
    unit(start: boolean): Promise<void>;
    removeUnit(): Promise<void>;
  };
  /** Registers runsc and writes Docker's caps. */
  daemon(runscPath: string): Promise<void>;
  /** postgres.env, kernel.env and the vault's model key: each created once, never replaced. */
  seed(): Promise<void>;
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
  sshTunnel(): string | undefined;
};

const STEPS = ["host packages", "directories and vault", "release", "route", "setup link"];
const progress = (say: InstallDeps["say"], n: number) => say(`AIDENHQ_PROGRESS=${n + 1}/${STEPS.length} ${Math.round(((n + 1) / STEPS.length) * 100)}% ${STEPS[n]}`);

/** Returns the process exit code. */
export async function install(d: InstallDeps, f: InstallFlags): Promise<number> {
  if (f.uninstall && f.dryRun) {
    d.say("dry run: would stop AidenHQ's containers and remove the updater service; nothing changed");
    return 0;
  }
  if (f.uninstall) {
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

  progress(d.say, 0);
  if (fresh) await d.daemon(await d.setup.packages());
  progress(d.say, 1);
  d.setup.dirs();
  await d.setup.vault();
  await d.seed();

  progress(d.say, 2);
  // An unfinished run (the updater replaced itself and was restarted by hand, a kill) carries on from its recorded phase first.
  if (before && !settled(before)) await resume(d.host, d.store);
  // A rollback that failed hard is repaired by this very command (the message a refused run gives): its failed step runs again first.
  if (before?.phase === "failed_hard") await repair(d.host, d.store);
  const now = await d.store.read();
  const running = now && settled(now) ? runningOf(now) : null;
  // The same release only re-verifies, once its services answer; a host whose containers are gone (an uninstall kept the record) is
  // brought up again by the same run, forced.
  const same = running?.release === manifest.release;
  const up = same ? await d.host.ready(10_000).then(() => true, () => false) : false;
  if (!same || !up) {
    await d.host.bootstrap(manifest);
    let end: UpdaterState;
    try {
      end = await runUpgrade(d.host, d.store, manifest, { origin: "install", manifestSha256: sha256, force: same });
    } catch (e) {
      if (e instanceof Refused) {
        d.say(`install refused: ${e.message}`);
        return 1;
      }
      throw e;
    }
    if (end.phase !== "good") {
      d.say(`install did not finish (${end.phase}): ${end.why ?? "no reason recorded"}`);
      return 1;
    }
  }
  await d.setup.unit(true);

  progress(d.say, 3);
  const current = d.exposure.read();
  const mode = f.exposure === "auto" ? chooseDefault(await d.exposure.facts()) : f.exposure;
  let live = current;
  let failed: string | undefined;
  if (mode !== current.mode || f.domain !== undefined) {
    try {
      const next = await d.exposure.resolve(mode, f.domain);
      const r = await d.exposure.switch(current, next);
      if (r.ok) live = next;
      else failed = r.hop;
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
    // The board stays on the route that verified: the restored previous one, else local (switched to and verified, never assumed).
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

  progress(d.say, 4);
  const args = ["setup-link", ...(f.oneClick && f.setupTokenHash ? ["--hash", f.setupTokenHash] : []), ...(f.ownerEmail ? ["--email", f.ownerEmail] : []), ...(f.ownerName ? ["--name", f.ownerName] : [])];
  const out = (await d.kernel(args)).trim().split("\n").pop() ?? "";
  d.say(`AIDENHQ_EXPOSURE=${live.mode}`);
  d.say(`AIDENHQ_BOARD_URL=${url}`);
  if (f.oneClick) d.say("AIDENHQ_SETUP_PRESET=ok");
  else d.say(`AIDENHQ_SETUP_URL=${url}${out}`);
  const tunnel = live.mode === "local" ? d.sshTunnel() : undefined;
  if (tunnel) d.say(`AIDENHQ_SSH_TUNNEL=${tunnel}`);
  return 0;
}

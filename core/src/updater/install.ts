// `aidenhq-updater install` (plan p7 Task 6): a fresh host becomes a running, verified AidenHQ, and a rerun converges: the same
// release only re-verifies, a newer one takes the upgrade path with the owner's authority, another mode switches. Every step is a
// Host or Setup call, so the whole sequence is tested with fakes. No URL is printed that was not verified on its real route.
import { type CoreManifest, type UpdaterState, settled } from "./decide.ts";
import { type Exposure } from "./compose.ts";
import { chooseDefault, type HostFacts, type Switch } from "./exposure.ts";
import { Refused } from "./manifest.ts";
import { runUpgrade, type Host } from "./run.ts";
import type { StateStore } from "./state.ts";

export type Mode = Exposure["mode"];
export type InstallFlags = { exposure: "auto" | Mode; domain?: string; oneClick: boolean; setupTokenHash?: string; dryRun: boolean; ownerEmail?: string; uninstall: boolean; release?: string };

export type InstallDeps = {
  say(line: string): void;
  store: StateStore;
  host: Host;
  /** The verified manifest for the named release, or the newest graduated one. */
  manifest(release: string | undefined): Promise<{ manifest: CoreManifest; sha256: string }>;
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
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Returns the process exit code. */
export async function install(d: InstallDeps, f: InstallFlags): Promise<number> {
  if (f.uninstall) {
    await d.down();
    await d.setup.removeUnit();
    d.say("AidenHQ is stopped and its service removed; your data and vault are kept under /var/lib/aidenhq.");
    return 0;
  }
  const { manifest, sha256 } = await d.manifest(f.release);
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
  // The release path every upgrade takes, gate and reopen record included; a rerun of the running release is only verified.
  const running = before && settled(before) ? before.to : null;
  if (!running || running.release !== manifest.release) {
    let end: UpdaterState;
    try {
      end = await runUpgrade(d.host, d.store, manifest, { origin: "install", manifestSha256: sha256 });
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
      failed = why(e);
    }
  }
  let route = await d.exposure.verify(live);
  if (!route.ok && !failed) failed = route.hop;
  if (failed) {
    // A route that does not work is never printed as the way in: the board stays on the mode that verified (local), loudly.
    d.say(`AIDENHQ_EXPOSURE=local`);
    d.say(`${mode} could not be verified: ${failed}`);
    if (f.oneClick) return 1;
    live = { mode: "local", lan: false };
    route = await d.exposure.verify(live);
  }
  const url = route.ok ? route.url : "http://localhost:3121";

  progress(d.say, 4);
  const args = ["setup-link", ...(f.oneClick && f.setupTokenHash ? ["--hash", f.setupTokenHash] : []), ...(f.ownerEmail ? ["--email", f.ownerEmail] : [])];
  const out = (await d.kernel(args)).trim().split("\n").pop() ?? "";
  d.say(`AIDENHQ_EXPOSURE=${live.mode}`);
  d.say(`AIDENHQ_BOARD_URL=${url}`);
  if (f.oneClick) d.say("AIDENHQ_SETUP_PRESET=ok");
  else d.say(`AIDENHQ_SETUP_URL=${url}${out}`);
  const tunnel = live.mode === "local" ? d.sshTunnel() : undefined;
  if (tunnel) d.say(`AIDENHQ_SSH_TUNNEL=${tunnel}`);
  return 0;
}

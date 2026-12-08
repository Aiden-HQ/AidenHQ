// The new core as the cutover drives it on a real host (plan p8 Task 9's `CoreSide`), beside a legacy install that keeps running
// until the commit point. Before `reopening` it changes nothing legacy owns: no legacy unit, vault path, container or Docker setting.
// The two installs share the compose project `aidenhq`, so before reopen only `postgres` and `kernel` are ever named (never a bare
// `up`, `stop` or `down`, never `--remove-orphans`), no network key is one legacy's file uses (compose matches networks by key:
// `moduleNetwork`), Docker's daemon.json is left alone (its runsc runtime is legacy's computers'),
// and the vault is the new core's own (`aidenhq-core-vault*`) without Docker requiring it yet.
import { chownSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CoreManifest, type UpdaterState } from "./decide.ts";
import { z } from "zod";
import { APP_HOST_ENV, type AppHostFacts, ArchiveOut, AppsPlanOut, CONNECTION_HOST_ENV, type ConnectionHostFacts, ConnectionsPlanOut, type Connections, LocalPortOut } from "./decide-cutover.ts";
import { LEGACY_ARCHIVE, LOCAL_ARCHIVE } from "../kinds/index.ts";
import { adapterVolume, HEADER, PROJECT, type Paths, UID } from "./compose.ts";
import { adapterLine, adapterPlans } from "./adapters-plan.ts";
import { type Exec, reason, writeWhole } from "./host.ts";
import type { LegacyHost, LegacyMounts, LocalRepo } from "./legacy-host.ts";
import type { Host } from "./run.ts";
import type { StateStore } from "./state.ts";
import { carryServices, servicePlans } from "./services-carry.ts";

/** The cutover's working paths (the argv contract with the importer). `dir` is root's (the held kernel mounts it read-only at the
 * same path, so nothing the kernel runs can redirect root's writes there); the vault view is mounted at its own path too. */
export type CutoverPaths = {
  /** Working directory: root's; its staged files are handed to the kernel's uid to read. */
  dir: string;
  /** The staged legacy root every held-kernel verb reads (`--from`). */
  staged: string;
  /** The local modules' ported scratch copy (`import --local-modules --to`), legacy's owner's. */
  local: string;
  next: string;
  /** Staged runner logs, kept across stagings (a file already copied whole is not copied again). */
  logs: string;
  /** `<schema>.sql` per legacy `app_*` schema. */
  ddl: string;
  connections: string;
  /** Legacy's vault files, copied into the new (encrypted) vault view for the tail stage, which removes them. */
  vault: string;
  /** Legacy's vault in transit, on tmpfs, as legacy's owner archived it. */
  archive: string;
  /** The list of what `legacyArchive` kept, for the tail stage to report (`--archived`). */
  archived: string;
  /** The core's archive of legacy data no official module owns (`legacy-archive/` in its data folder); never removed. */
  kept: string;
};
/**
 * The new core as the cutover drives it. Until `reopening` nothing here may change a legacy unit, legacy's vault view or a
 * legacy container: the two installs share the compose project name, so before reopen only the `postgres` and `kernel`
 * services are ever named, never a bare `up`, `stop` or `down`.
 */
export interface CoreSide {
  disk(): Promise<{ free: number; total: number; dev: number }>;
  /** Docker's data root's filesystem (where app volumes live), read only. */
  dockerDisk(): Promise<{ free: number; total: number; dev: number }>;
  /** New-core data is on this host (an install's state.json, or a database a layout started). */
  installed(): Promise<boolean>;
  /** The new vault's file, or null. */
  vaultRead(name: string): Promise<string | null>;
  /** Written in place, 0600. */
  vaultWrite(name: string, text: string): Promise<void>;
  /** Phase 7's install steps up to the release, without Caddy and without a published port: host packages, directories, the
   * vault, env files, images, Postgres up and `migrate`. The kernel is not started. `mark` is written durably to the core's
   * data directory before anything that makes `installed()` true, so an interrupted layout is still recognisably this verb's. */
  /** `runners`: legacy runs CI runners, so their image is pulled and their firewall rule loaded before anything of legacy is retired. */
  layout(release: CoreManifest, mark: string, runners?: boolean): Promise<void>;
  /** The mark the layout that made this host's core data wrote, or null. */
  layoutMark(): Promise<string | null>;
  /** The kernel started held (it opens only at `open`). */
  startHeld(release: CoreManifest): Promise<void>;
  /** `aidenhq <args>` on `release`'s image (the argv contract with the importer): `import --stage-copy` and `import --check` as a
   * one-shot with legacy mounted read-only, run as the checkout's owner; every other verb in the held kernel's container. The
   * legacy warehouse is named by `AIDENHQ_LEGACY_WAREHOUSE_URL` in the environment (never argv: it carries a password). Its output,
   * or a throw naming the verb. */
  kernel(args: string[], release: CoreManifest, env?: Record<string, string>): Promise<string>;
  /** Each legacy app and what carries into it (`import --apps`): `held`, the held kernel's loaded apps over the staged copy (what the
   * tail writes to); else a one-shot on the release's own manifests over legacy's root (the dry run). */
  appsPlan(release: CoreManifest, facts: AppHostFacts, held: boolean): Promise<AppsPlanOut["apps"]>;
  /** A legacy app's volume copied into the new app's own (made again whole, so a repeat converges); legacy's stays as it is. */
  copyAppVolume(release: CoreManifest, app: string, from: { name: string; kind: "volume" | "dir" }): Promise<void>;
  /** With legacy stopped and its vault unpacked: each official module's services' data and keys legacy kept (self-hosted Primer's
   * database and documents), into the release's volumes and the new vault. One line per module. */
  carryServices(release: CoreManifest, legacyData: string): Promise<string[]>;
  /** With legacy stopped: whatever of legacy's data no official module owns, copied untouched (owner, mode, times) into the core's
   * `legacy-archive/` folder by `import --archive` as root, never deleted; its list, with the warehouse dumps legacy's host made under
   * `warehouse/` (`legacy.archiveWarehouse`), written to `cutoverPaths.archived`. One line per item. */
  legacyArchive(release: CoreManifest, warehouse: { name: string; file: string; size: number }[]): Promise<string[]>;
  /** With legacy stopped: each local code host repository copied whole (every ref and object) into the kernel's local repos, the kernel's
   * uid's, replacing what the held kernel made there (its first start provisions an empty local instance repository). One line per repo. */
  carryLocalRepos(repos: LocalRepo[]): Promise<string[]>;
  /** Each adapter's session and generated keys carried from legacy (stopped by now: one client per session) into the adapter's volume
   * and the vault, so it starts signed in; returns one line per adapter. Needs legacy's vault unpacked (`legacyVault`). `data` is legacy's data directory. */
  carryAdapters(release: CoreManifest, data: string): Promise<string[]>;
  /** After open: a Viewer service-account token for the local Grafana, minted through its API with the admin password the vault holds and
   * stored as `grafana_service_account_token` (legacy's Grafana database is not carried, so its token is gone). Idempotent; a line, or a throw. */
  mintGrafanaToken(): Promise<string>;
  /** Each connection legacy had a sign-in or key for, and whether it carries (`import --connections-plan`), as a one-shot on the release's own manifests. */
  connectionsPlan(release: CoreManifest, facts: ConnectionHostFacts): Promise<ConnectionsPlanOut["connections"]>;
  /** Where the importer reads and writes (`--from`, `--ddl`, `--runner-logs`, `--connections`, `--legacy-vault`). */
  readonly cutoverPaths: CutoverPaths;
  /** The operator's connections map, written where the importer reads it (again before each stage: a discard removes it). */
  connections(map: Connections): Promise<void>;
  /** A fresh staged copy of what the import reads (`import --stage-copy` as legacy's owner), handed to the kernel's uid and swapped in;
   * the local modules as the instance commit `instanceSha` holds them. */
  stage(release: CoreManifest, instanceSha?: string): Promise<void>;
  /** Legacy's local modules ported by the release's codemod (`import --local-modules`) as legacy's owner: into `dir`
   * (`<dir>/modules/<name>/manifest.yaml`) when `keep`, else a throwaway copy (the dry run). Each module's state and line. */
  localPort(release: CoreManifest, keep: boolean): Promise<{ dir: string; modules: LocalPortOut["modules"] }>;
  /** After the commit point: each local module left off, its folder, its agents' memory and its apps' volume and secret names (never a
   * value) kept in `<data>/legacy-archive/local-modules/<name>/`. Returns the folder. */
  archiveLocal(m: { module: string; agents: string[]; apps: string[]; line: string }, facts: AppHostFacts): Promise<string>;
  /** Legacy's vault, as its owner archived it (`archive`), unpacked into the new vault's view for the tail stage; the archive goes. */
  legacyVault(archive: string): Promise<void>;
  /** The staged copies removed (and a vault archive an interrupted attempt left). */
  unstage(): Promise<void>;
  /** After open: legacy's tailscale or public exposure carried into the new updater's, switched to and verified. */
  exposure(): Promise<void>;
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


export function cutoverPaths(paths: Paths): CutoverPaths {
  const dir = join(paths.data, "cutover");
  return { dir, local: join(dir, "local-port"), staged: join(dir, "legacy"), next: join(dir, "legacy.next"), logs: join(dir, "runner-logs"), ddl: join(dir, "warehouse-ddl"), connections: join(dir, "connections.json"), vault: join(paths.secrets, "cutover-legacy"), archive: join(paths.run, "cutover-vault.tar"), archived: join(dir, "archived.json"), kept: join(paths.data, LEGACY_ARCHIVE) };
}

/** The file in the core's data directory that names the cutover attempt that laid it out. */
export const LAYOUT_MARK = "cutover-layout";
const WAREHOUSE_ENV = "AIDENHQ_LEGACY_WAREHOUSE_URL";
const POLL_MS = 2_000;
// A held kernel loads every module before it opens its control socket (15 s on the rehearsal host).
const HELD_MS = 300_000;
const LEGACY_NETWORK = "legacy_warehouse";
// An app's own volume as the launcher names and labels it (core/launcher/kinds.ts appVolume, docker.ts EXTRA.app, protocol.ts
// appRunId), so its first start takes the copy as its own; the cutover's mark lets a discard remove only what a cutover made.
const appVolume = (app: string) => `aidenhq-app-${app}-data`;
const CUTOVER_VOLUME = "aidenhq.cutover";
// The tools a legacy host already has: the cutover installs no package (the host's own pins stay as legacy set them).
const NEEDED = ["docker", "gocryptfs", "systemd-creds", "runsc", "mountpoint"];

export type CoreSideDeps = {
  paths: Paths;
  exec: Exec;
  /** The release Host (its compose prefix is this install's base file) and the render it writes before anything starts. */
  host: Pick<Host, "pull" | "migrate" | "prepared" | "ready" | "open" | "up"> & { render(release: CoreManifest): Promise<void>; installProfiles(): Promise<void>; applyDaemonConfig(runscPath: string): Promise<boolean>; networkUp(): Promise<{ ci: boolean }> };
  setup: { dirs(): void; vault(v: { docker?: boolean }): Promise<unknown>; dockerCaps(): Promise<void>; dockerNeedsVault(): Promise<void>; dropLegacyVaultRequirement(): Promise<void>; unit(bin: string, start: boolean): Promise<void> };
  /** postgres.env, kernel.env and the vault's generated secrets, except `skip`. */
  seed(skip: readonly string[]): void;
  legacy: Pick<LegacyHost, "mounts" | "warehouseAccess">;
  /** The updater's own state: `adopt` records the release as running there. */
  store: Pick<StateStore, "write">;
  stateDir: string;
  verifyRoute(): Promise<{ ok: true } | { ok: false; hop: string }>;
  /** Where the updater service runs from. */
  bin: string;
  /** The release's updater at `bin`, verified against the manifest's digest (replaced when it differs). */
  updater(release: CoreManifest): Promise<void>;
  /** After reopen: legacy's exposure carried into the new updater's, switched to and verified (a throw names the hop). */
  exposure(): Promise<void>;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
  /** The HTTP client for Grafana's API (a test hands its own). */
  fetch?: typeof fetch;
};

/** Grafana is published on the host's loopback here (monitoring's module). */
export const GRAFANA_URL = "http://127.0.0.1:3131";
const GRAFANA_PASSWORD = "grafana_admin_password";
const GRAFANA_TOKEN = "grafana_service_account_token";
const VIEWER = "aidenhq-viewer";
const Made = z.object({ id: z.number().optional() });
const Found = z.object({ serviceAccounts: z.array(z.object({ id: z.number(), name: z.string() })).default([]) });
const Key = z.object({ key: z.string().optional() });

export function cutoverCore(d: CoreSideDeps): CoreSide {
  const { paths, exec: run } = d;
  const P = cutoverPaths(paths);
  const composeFile = join(paths.opt, "compose.yaml");
  const override = join(paths.opt, "compose.cutover.yaml");
  const compose = ["docker", "compose", "-p", PROJECT, "-f", composeFile];
  const mark = join(paths.data, LAYOUT_MARK);
  const now = d.now ?? (() => new Date());
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ok = async (argv: string[], what: string, x: Parameters<Exec>[1] = {}) => {
    const r = await run(argv, x);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${reason(r)}`);
    return r;
  };
  // `-h`: a symlink planted in the tree is changed itself, never what it points at.
  const owner = (path: string, uid: number, gid: number) => ok(["chown", "-R", "-h", `${uid}:${gid}`, path], `handing ${path} to ${uid}`);
  // Only the release's own services, by name: the project also holds legacy's containers.
  const named = async (verb: string[], what: string) => {
    if (existsSync(composeFile)) await ok([...compose, ...verb, "postgres", "kernel"], what);
  };

  /** A verb on the release image with legacy mounted read-only, run as the checkout's owner: no database, no kernel. */
  async function oneShot(release: CoreManifest, args: string[], o: { rw?: string[]; ro?: string[]; warehouse: boolean; env?: Record<string, string>; root?: boolean }) {
    const m: LegacyMounts = await d.legacy.mounts();
    const wh = o.warehouse ? await d.legacy.warehouseAccess() : null;
    const ro = [m.root, ...(m.data ? [m.data] : []), ...(m.instance ? [m.instance] : []), ...(m.logs ? [m.logs] : []), ...(args.includes("--notes-from") && m.notes ? [m.notes] : []), ...(o.ro ?? [])];
    const image = release.images.aidenhq;
    if (!image) throw new Error(`${release.release} pins no kernel image`);
    const argv = [
      "docker", "run", "--rm", "--user", o.root ? "0:0" : `${m.uid}:${m.gid}`, "--network", wh ? wh.network : "none", "--security-opt", "no-new-privileges",
      ...ro.flatMap((p) => ["-v", `${p}:${p}:ro`]),
      ...(o.rw ?? []).flatMap((p) => ["-v", `${p}:${p}`]),
      ...(wh ? ["-e", WAREHOUSE_ENV] : []),
      ...Object.keys(o.env ?? {}).flatMap((k) => ["-e", k]),
      image, ...args,
    ];
    const env = { ...(o.env ?? {}), ...(wh ? { [WAREHOUSE_ENV]: wh.url } : {}) };
    return (await ok(argv, `aidenhq ${args.slice(0, 2).join(" ")}`, Object.keys(env).length ? { env } : {})).out;
  }

  const vaultFile = (name: string) => join(paths.secrets, name);

  async function kernel(args: string[], release: CoreManifest, extra: Record<string, string> = {}): Promise<string> {
    if (args[0] === "import" && args.includes("--stage-copy")) {
      const to = args[args.indexOf("--to") + 1] ?? "";
      const logs = args[args.indexOf("--logs-to") + 1] ?? "";
      return oneShot(release, args, { rw: [to, logs], warehouse: false });
    }
    if (args[0] === "import" && args.includes("--check")) return oneShot(release, args, { ro: [P.connections], warehouse: true });
    if (args[0] === "import" && (args.includes("--apps") || args.includes("--connections-plan")) && !args.includes("--held")) return oneShot(release, args, { warehouse: false, env: extra });
    if (args[0] === "import" && args.includes("--local-modules")) return oneShot(release, args, { warehouse: false, ...(args.includes("--to") ? { rw: [args[args.indexOf("--to") + 1] ?? ""] } : {}) });
    // Reopen step (2): a one-off container from the kernel's own definition, so a resumed reopening works whether or not the kernel
    // container is up (a crash in the route step can leave it stopped or gone); postgres is started first if it is down.
    if (args[0] === "accounts") return (await ok([...compose, "run", "--rm", "-T", "kernel", ...args], "aidenhq accounts --live")).out;
    // The stages and verify read legacy's warehouse; the URL reaches the kernel only through this child's environment.
    const warehouse = args[0] === "verify" || (args[0] === "import" && args.includes("--stage"));
    const wh = warehouse ? await d.legacy.warehouseAccess() : null;
    const env = { ...extra, ...(wh ? { [WAREHOUSE_ENV]: wh.url } : {}) };
    const r = await ok([...compose, "exec", "-T", ...Object.keys(env).flatMap((k) => ["-e", k]), "kernel", "aidenhq", ...args], `aidenhq ${args.slice(0, 2).join(" ")}`, Object.keys(env).length ? { env } : {});
    return r.out;
  }
  const unstage = () => {
    rmSync(P.dir, { recursive: true, force: true });
    rmSync(P.vault, { recursive: true, force: true });
    rmSync(P.archive, { force: true });
  };

  // In place, never a rename: a container that mounted the file keeps reading the same inode. A nested name's folders are made. The
  // file is the kernel uid's, as the vault's own are (a module service reads its own through the vault's group).
  async function vaultWrite(name: string, text: string) {
    mkdirSync(dirname(vaultFile(name)), { recursive: true, mode: 0o700 });
    const fd = openSync(vaultFile(name), "w", 0o600);
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    if (process.getuid?.() === 0) chownSync(vaultFile(name), UID, UID);
  }

  // An adapter's `/data` volume made again whole under the name and labels compose gives it, then each session folder copied in by the
  // release's own Postgres image with no network (legacy's folder read-only), owned by the adapter's user. Only a volume a cutover made
  // is replaced: any other of that name is someone's data, and the copy stops on it.
  async function copyAdapterSession(image: string, module: string, from: string, entries: string[]) {
    const to = adapterVolume(module);
    const have = await run(["docker", "volume", "inspect", "-f", `{{index .Labels "${CUTOVER_VOLUME}"}}`, to]);
    if (have.code === 0 && have.out.trim() !== "1") throw new Error(`${to} already exists and no cutover made it: move its data aside, then run the cutover again`);
    if (have.code === 0) await ok(["docker", "volume", "rm", to], `removing ${to} before copying again`);
    else if (!/no such volume/i.test(have.err)) throw new Error(`reading ${to} failed (exit ${have.code}): ${have.err.trim().slice(0, 200)}`);
    await ok(["docker", "volume", "create", "--label", `com.docker.compose.project=${PROJECT}`, "--label", `com.docker.compose.volume=${module}-data`, "--label", `${CUTOVER_VOLUME}=1`, to], `making ${to}`);
    const script = 'set -e; for e in "$@"; do mkdir -p "/to/$e"; cp -a "/from/$e/." "/to/$e/"; done; chown -R -h "$OWNER" /to';
    await ok(["docker", "run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "sh", "-e", `OWNER=${UID}:${UID}`, "-v", `${from}:/from:ro`, "-v", `${to}:/to`, image, "-c", script, "sh", ...entries], `copying ${module}'s session`);
  }

  return {
    dumps: paths.dumps,
    cutoverPaths: P,

    // Read only (a dry run calls it): the filesystem of the nearest directory that exists, never one made for the probe.
    async disk() {
      let at = paths.data;
      while (!existsSync(at)) at = dirname(at);
      const f = statfsSync(at);
      return { free: f.bavail * f.bsize, total: f.blocks * f.bsize, dev: statSync(at).dev };
    },
    async dockerDisk() {
      const at = (await ok(["docker", "info", "-f", "{{.DockerRootDir}}"], "finding Docker's data root")).out.trim();
      const f = statfsSync(at);
      return { free: f.bavail * f.bsize, total: f.blocks * f.bsize, dev: statSync(at).dev };
    },
    // Any new-core data on the host counts, not only a finished install's state.json.
    async installed() {
      return existsSync(join(d.stateDir, "state.json")) || existsSync(join(paths.data, "postgres"));
    },
    async layoutMark() {
      return existsSync(mark) ? readFileSync(mark, "utf8").trim() : null;
    },
    async vaultRead(name) {
      return existsSync(vaultFile(name)) ? readFileSync(vaultFile(name), "utf8") : null;
    },
    vaultWrite,

    async layout(release, attempt, runners = false) {
      for (const tool of NEEDED) await ok(["sh", "-c", `command -v ${tool}`], `finding ${tool} (the cutover installs no package: install it first)`);
      await ok(["docker", "compose", "version"], "finding docker compose");
      // The mark first: from here on an interrupted layout is recognisably this attempt's.
      mkdirSync(paths.data, { recursive: true });
      writeWhole(mark, `${attempt}\n`, 0o600);
      d.setup.dirs();
      await d.setup.vault({ docker: false });
      // `auth_secret` is legacy's, written by the cutover after this step and before the kernel's first start.
      d.seed(["auth_secret"]);
      await d.host.installProfiles();
      // Legacy's runners' image too, before anything of legacy is retired: a release whose runners can't be pulled here stops now.
      await d.host.pull([release.images.postgres, release.images.aidenhq, ...(runners ? [release.images["ci-runner"]] : [])].filter((i): i is string => Boolean(i)));
      // And their firewall rule: without it the new core would start no runner after legacy's are gone.
      if (runners && !(await d.host.networkUp()).ci) throw new Error("the CI runners' firewall rule did not load on this host: legacy's runners would have no replacement");
      await d.host.render(release);
      await ok([...compose, "up", "-d", "postgres"], "starting the new core's postgres");
      for (let i = 0; (await run([...compose, "exec", "-T", "postgres", "pg_isready", "-h", "127.0.0.1"])).code !== 0; i++) {
        if (i >= 60) throw new Error("the new core's postgres did not accept connections within 2 minutes");
        await sleep(POLL_MS);
      }
      const image = release.images.aidenhq;
      if (!image) throw new Error(`${release.release} pins no kernel image`);
      await d.host.migrate(image);
    },

    // Held: it opens only at `open`. A cutover-only override joins it to legacy's warehouse network for the import and verify,
    // mounts the staged copies read-only, and names its own database by container name: legacy's warehouse is `postgres` on that
    // network too.
    async startHeld() {
      const wh = await d.legacy.warehouseAccess();
      const env = readFileSync(join(paths.opt, "kernel.env"), "utf8");
      const url = /^DATABASE_URL=(.+)$/m.exec(env)?.[1];
      if (!url || !url.includes("@postgres:")) throw new Error("kernel.env names no DATABASE_URL on the postgres service");
      const kernelService = { networks: ["internal", LEGACY_NETWORK], environment: { DATABASE_URL: url.replace("@postgres:", `@${PROJECT}-postgres-1:`) }, volumes: [`${P.dir}:${P.dir}:ro`] };
      const doc = { services: { kernel: kernelService }, networks: { [LEGACY_NETWORK]: { external: true, name: wh.network } } };
      // It holds the database password, as kernel.env does.
      writeWhole(override, `${HEADER}${JSON.stringify(doc, null, 2)}\n`, 0o600);
      await ok([...compose, "-f", override, "up", "-d", "kernel"], "starting the held kernel");
      // The stages talk to it over its control socket, which it opens only once prepared (its modules loaded).
      await d.host.prepared(HELD_MS);
    },

    kernel,

    async appsPlan(release, facts, held) {
      const args = held ? ["import", "--apps", "--held", "--from", P.staged] : ["import", "--apps", "--from", (await d.legacy.mounts()).root];
      return AppsPlanOut.parse(JSON.parse(await kernel(args, release, { [APP_HOST_ENV]: JSON.stringify(facts) }))).apps;
    },

    // With legacy stopped: the new volume made again, then legacy's files copied in as they are (owners and modes kept), by the
    // release's own Postgres image with no network; legacy's volume is mounted read-only.
    async copyAppVolume(release, app, from) {
      const image = release.images.postgres;
      if (!image) throw new Error(`${release.release} pins no postgres image`);
      const to = appVolume(app);
      // Only a volume a cutover made is replaced: any other of that name is someone's data, and the copy stops on it.
      const have = await run(["docker", "volume", "inspect", "-f", `{{index .Labels "${CUTOVER_VOLUME}"}}`, to]);
      if (have.code === 0 && have.out.trim() !== "1") throw new Error(`${to} already exists and no cutover made it: move its data aside, then run the cutover again`);
      if (have.code === 0) await ok(["docker", "volume", "rm", to], `removing ${to} before copying again`);
      else if (!/no such volume/i.test(have.err)) throw new Error(`reading ${to} failed (exit ${have.code}): ${have.err.trim().slice(0, 200)}`);
      await ok(["docker", "volume", "create", "--label", `aidenhq.app=app-${app}`, "--label", `${CUTOVER_VOLUME}=1`, to], `making ${to}`);
      await ok(["docker", "run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "cp", "-v", `${from.name}:/from:ro`, "-v", `${to}:/to`, image, "-a", "/from/.", "/to/"], `copying ${app}'s volume`);
    },

    // As root (legacy's modules' services wrote files under their own users), with no network and legacy read-only: only the archive is written.
    async legacyArchive(release, warehouse) {
      const to = P.kept;
      mkdirSync(to, { recursive: true, mode: 0o700 });
      const out = await oneShot(release, ["import", "--archive", "--from", (await d.legacy.mounts()).root, "--to", to], { rw: [to], warehouse: false, root: true });
      const archived: ArchiveOut["archived"] = [...ArchiveOut.parse(JSON.parse(out)).archived, ...warehouse.map((w) => ({ path: `warehouse/${w.file}`, from: `warehouse:${w.name}`, size: w.size, module: null }))];
      mkdirSync(P.dir, { recursive: true, mode: 0o755 });
      writeWhole(P.archived, `${JSON.stringify({ archived })}\n`, 0o644);
      return archived.map((a) => `kept ${a.from}${a.tables ? ` (tables ${a.tables.join(", ")})` : ""} untouched in ${LEGACY_ARCHIVE}/${a.path} (${a.size} bytes${a.module ? `, module ${a.module}` : ""})`);
    },

    async carryLocalRepos(repos) {
      // Where the kernel keeps org `local` (runtime/computers.ts `localRepos`: its data dir's codehost-local).
      const to = join(paths.data, "kernel", "codehost-local");
      mkdirSync(to, { recursive: true });
      const lines: string[] = [];
      for (const r of repos) {
        const dest = join(to, `${r.name}.git`);
        // Made again whole: the held kernel's own provisioning (an empty local instance repository) or an earlier attempt's copy goes.
        rmSync(dest, { recursive: true, force: true });
        cpSync(r.dir, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        lines.push(`local repository local/${r.name}: carried whole`);
      }
      // The kernel's alone, as its own repos are (`-h`: a link copied in is changed itself).
      if (repos.length) await owner(to, UID, UID);
      return lines;
    },

    async carryServices(release, legacyData) {
      const image = release.images.postgres;
      if (!image) throw new Error(`${release.release} pins no postgres image`);
      // Regular files only: a link in legacy's vault is never followed.
      const vaultNames = existsSync(P.vault) ? readdirSync(P.vault).filter((n) => lstatSync(join(P.vault, n)).isFile()) : [];
      const plans = servicePlans(release, { dataHas: (rel) => existsSync(join(legacyData, rel)), vaultNames });
      const legacyVault = { read: (name: string) => (vaultNames.includes(name) ? readFileSync(join(P.vault, name), "utf8") : null) };
      return carryServices({ exec: run, image, legacyData, legacyVault, vaultWrite, label: CUTOVER_VOLUME }, plans);
    },

    // With legacy stopped (never two clients of one session) and its vault unpacked: the generated keys into the new vault, in place, and
    // the session folders into the adapter's own volume (as compose names it, so `up` adopts it), owned by the adapter's user.
    async carryAdapters(release, data) {
      const image = release.images.postgres;
      if (!image) throw new Error(`${release.release} pins no postgres image`);
      const names = existsSync(P.vault) ? readdirSync(P.vault, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : [];
      // A folder that is a link is not a session: the copy reads only real folders inside legacy's own data.
      const real = (rel: string) => existsSync(join(data, rel)) && lstatSync(join(data, rel)).isDirectory();
      const lines: string[] = [];
      for (const p of adapterPlans(release, { dataHas: real, vaultNames: names })) {
        for (const key of p.keys) await vaultWrite(key, readFileSync(join(P.vault, key), "utf8"));
        if (p.copy) await copyAdapterSession(image, p.module, join(data, p.copy.from), p.copy.entries);
        lines.push(adapterLine(p));
      }
      // Legacy's Grafana admin password, which the new Grafana reads and the token mint signs in with (legacy's database is not carried, its account is made again from this).
      if (names.includes(GRAFANA_PASSWORD) && !(await this.vaultRead(GRAFANA_PASSWORD))?.trim()) await vaultWrite(GRAFANA_PASSWORD, readFileSync(join(P.vault, GRAFANA_PASSWORD), "utf8"));
      return lines;
    },

    async mintGrafanaToken() {
      const password = (await this.vaultRead(GRAFANA_PASSWORD))?.trim();
      if (!password) return "grafana: no admin password in the vault, so no local Grafana to mint a token for";
      const http = d.fetch ?? fetch;
      const auth = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`, "content-type": "application/json" });
      const call = (path: string, init: RequestInit, headers: Record<string, string>) => http(`${GRAFANA_URL}${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
      // Grafana starts a moment after `up`, and only a release that places monitoring has one at all.
      let up = false;
      for (let i = 0; i < 150 && !up; i++) {
        up = await call("/api/health", {}, {}).then((r) => r.ok, () => false);
        if (!up) await sleep(2_000);
      }
      if (!up) throw new Error("grafana did not answer within 5 minutes (the release places monitoring's services; until it does there is no local Grafana)");
      // A token already stored that Grafana accepts is the answer: minting again would pile up tokens.
      const have = (await this.vaultRead(GRAFANA_TOKEN))?.trim();
      if (have && (await call("/api/user", {}, { authorization: `Bearer ${have}` }).then((r) => r.ok, () => false))) return "grafana: its Viewer service-account token is already in place";
      const admin = auth("admin", password);
      const made = await call("/api/serviceaccounts", { method: "POST", body: JSON.stringify({ name: VIEWER, role: "Viewer" }) }, admin);
      let id: number | undefined;
      if (made.ok) id = Made.parse(await made.json()).id;
      else if (made.status === 400 || made.status === 409) {
        const found = Found.parse(await (await call(`/api/serviceaccounts/search?query=${VIEWER}`, {}, admin)).json());
        id = found.serviceAccounts?.find((a) => a.name === VIEWER)?.id;
      } else throw new Error(`grafana refused the service account (HTTP ${made.status}): check grafana_admin_password`);
      if (id === undefined) throw new Error("grafana made no service account id");
      const tok = await call(`/api/serviceaccounts/${id}/tokens`, { method: "POST", body: JSON.stringify({ name: `aidenhq-${now().toISOString().replace(/[^0-9]/g, "")}` }) }, admin);
      const key = tok.ok ? Key.parse(await tok.json()).key : undefined;
      if (!key) throw new Error(`grafana made no token (HTTP ${tok.status})`);
      await vaultWrite(GRAFANA_TOKEN, key);
      return "grafana: minted a Viewer service-account token and stored it in the vault";
    },

    async connectionsPlan(release, facts) {
      return ConnectionsPlanOut.parse(JSON.parse(await kernel(["import", "--connections-plan", "--from", (await d.legacy.mounts()).root], release, { [CONNECTION_HOST_ENV]: JSON.stringify(facts) }))).connections;
    },

    async connections(map: Connections) {
      mkdirSync(P.dir, { recursive: true, mode: 0o755 });
      writeWhole(P.connections, `${JSON.stringify(map, null, 2)}\n`, 0o644);
    },

    // A fresh copy of what the import reads, made by the release image as legacy's owner, then handed to the kernel's uid and swapped in.
    async stage(release, instanceSha) {
      const m = await d.legacy.mounts();
      mkdirSync(P.dir, { recursive: true, mode: 0o755 });
      rmSync(P.next, { recursive: true, force: true });
      mkdirSync(P.next, { recursive: true, mode: 0o700 });
      mkdirSync(P.logs, { recursive: true, mode: 0o700 });
      await owner(P.next, m.uid, m.gid);
      await owner(P.logs, m.uid, m.gid);
      await kernel(["import", "--stage-copy", "--from", m.root, "--to", P.next, "--logs-to", P.logs, ...(m.logs ? ["--runner-logs", m.logs] : []), ...(m.notes ? ["--notes-from", m.notes] : []), ...(instanceSha ? ["--instance-sha", instanceSha] : [])], release);
      // The kernel reads them; `dir` itself stays root's.
      for (const p of [P.next, P.logs, P.ddl]) if (existsSync(p)) await owner(p, UID, UID);
      rmSync(P.staged, { recursive: true, force: true });
      renameSync(P.next, P.staged);
    },

    async localPort(release, keep) {
      const m = await d.legacy.mounts();
      if (!keep) return { dir: "", modules: LocalPortOut.parse(JSON.parse(await kernel(["import", "--local-modules", "--from", m.root], release))).modules };
      mkdirSync(P.dir, { recursive: true, mode: 0o755 });
      rmSync(P.local, { recursive: true, force: true });
      mkdirSync(P.local, { recursive: true, mode: 0o700 });
      await owner(P.local, m.uid, m.gid);
      return { dir: P.local, modules: LocalPortOut.parse(JSON.parse(await kernel(["import", "--local-modules", "--from", m.root, "--to", P.local], release))).modules };
    },

    async archiveLocal(lm, facts) {
      const m = await d.legacy.mounts();
      const to = join(paths.data, LOCAL_ARCHIVE, lm.module);
      mkdirSync(to, { recursive: true, mode: 0o700 });
      if (m.instance && existsSync(join(m.instance, "modules", lm.module))) cpSync(join(m.instance, "modules", lm.module), join(to, "module"), { recursive: true, verbatimSymlinks: true });
      const memory = join(m.data ?? join(m.root, "data"), "kernel", "memory", "agents");
      for (const key of lm.agents) {
        const file = join(memory, `${key}.json`);
        // A plain file only (a link would carry the copy elsewhere); the key's form is the schema's (decide-cutover.ts).
        if (!existsSync(file) || !lstatSync(file).isFile()) continue;
        mkdirSync(join(to, "memory"), { recursive: true, mode: 0o700 });
        cpSync(file, join(to, "memory", `${key}.json`));
      }
      const apps = lm.apps.map((app) => ({ app, volumes: facts.volumes.filter((v) => v.app === app).map((v) => v.name), secrets: facts.secrets.filter((s) => s.startsWith(`${app}/`)) }));
      writeWhole(join(to, "archive.json"), `${JSON.stringify({ module: lm.module, why: lm.line, agents: lm.agents, apps, kept: "the volumes stay in Docker and the secrets in legacy's vault, as legacy left them" }, null, 2)}\n`, 0o600);
      return to;
    },

    // Legacy's owner archived its vault (`archive`); unpacked into the new vault's view, the archive removed either way.
    async legacyVault(archive) {
      try {
        rmSync(P.vault, { recursive: true, force: true });
        mkdirSync(P.vault, { recursive: true, mode: 0o700 });
        await ok(["tar", "-xf", archive, "-C", P.vault, "--no-same-owner"], "unpacking legacy's vault into the new vault");
      } finally {
        rmSync(archive, { force: true });
      }
    },

    unstage: async () => unstage(),

    // Into a scratch database, its `public` renamed, then that one schema into the core's database in one transaction.
    async restorePaperclip(file) {
      const U = '"${POSTGRES_USER:-postgres}"';
      const DB = '"${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"';
      const inPg = (script: string, what: string, x: Parameters<Exec>[1] = {}) => ok([...compose, "exec", "-T", "postgres", "bash", "-o", "pipefail", "-c", script], what, x);
      await inPg(`dropdb -U ${U} --if-exists --force cutover_scratch && createdb -U ${U} cutover_scratch`, "making Paperclip's scratch database");
      await inPg(`pg_restore -U ${U} -d cutover_scratch --no-owner --no-privileges --exit-on-error`, "restoring Paperclip's dump", { stdinFile: file });
      // The rename takes the extensions installed in `public` along (Paperclip's pg_trgm and fuzzystrmatch), and a schema's dump
      // carries no extension: they go back to a new `public`, so the dump names `public.gin_trgm_ops`, and the core gets them there.
      await inPg(
        `set -e; q() { psql -U ${U} -d cutover_scratch -v ON_ERROR_STOP=1 -qAt "$@"; }; q -c 'alter schema public rename to cutover_pc' -c 'create schema public'; exts=$(q -c "select quote_ident(extname) from pg_extension where extnamespace = 'cutover_pc'::regnamespace"); for e in $exts; do q -c "alter extension $e set schema public"; done`,
        "naming Paperclip's schema",
      );
      // The whole export first, then the replacement in one transaction: a failed export never touches the core's copy.
      await inPg(
        `set -e; f=$(mktemp); trap 'rm -f "$f"' EXIT; psql -U ${U} -d cutover_scratch -v ON_ERROR_STOP=1 -qAt -c "select 'create extension if not exists ' || quote_ident(extname) || ' with schema public cascade;' from pg_extension where extnamespace = 'public'::regnamespace" > "$f"; echo 'drop schema if exists cutover_pc cascade;' >> "$f"; pg_dump -U ${U} --no-owner --no-privileges -n cutover_pc cutover_scratch >> "$f"; psql -U ${U} -d ${DB} -v ON_ERROR_STOP=1 -q --single-transaction -f "$f"`,
        "copying Paperclip's schema into the core",
      );
      await inPg(`dropdb -U ${U} --if-exists --force cutover_scratch`, "dropping Paperclip's scratch database");
    },

    prepared: (ms) => d.host.prepared(ms),
    stop: () => named(["stop"], "stopping the new core"),
    async discard() {
      await named(["rm", "-s", "-f"], "removing the new core's containers");
      // The app volumes a cutover copied: a retry copies them again from legacy's.
      const made = (await ok(["docker", "volume", "ls", "-q", "--filter", `label=${CUTOVER_VOLUME}`], "listing the copied app volumes")).out.split("\n").filter(Boolean);
      if (made.length) await ok(["docker", "volume", "rm", ...made], "removing the copied app volumes");
      rmSync(join(paths.data, "postgres"), { recursive: true, force: true });
      rmSync(override, { force: true });
      unstage();
      rmSync(mark, { force: true });
    },

    // After the commit point: Docker's settings (runsc, caps), Docker requiring the new vault, then the whole release from the base
    // file (which also recreates the kernel without the cutover override and removes legacy's stopped containers of the project).
    async route(release) {
      await d.setup.dockerCaps();
      const runsc = (await ok(["sh", "-c", "command -v runsc"], "finding runsc")).out.trim();
      await d.host.applyDaemonConfig(runsc);
      await d.setup.dockerNeedsVault();
      await d.setup.dropLegacyVaultRequirement();
      rmSync(override, { force: true });
      await d.host.up(release);
    },
    // Once open (its route verifies only against a ready kernel): the owner's tailnet or public board carried over.
    exposure: () => d.exposure(),
    open: (release) => d.host.open(release),
    ready: (ms) => d.host.ready(ms),
    verifyRoute: () => d.verifyRoute(),

    async adopt(release, manifestSha256) {
      const at = now().toISOString();
      const state: UpdaterState = { phase: "good", settled: true, to: release, from: null, origin: "cli", manifestSha256, attempt: at, force: false, nightly: false, dumpDue: false, dumped: false, replaced: false, why: null, at };
      // The service runs the release's own updater, checked against its digest, never whichever binary ran the cutover.
      await d.updater(release);
      await d.store.write(state);
      await d.setup.unit(d.bin, true);
    },
  };
}

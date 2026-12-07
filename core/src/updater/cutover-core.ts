// The new core as the cutover drives it on a real host (plan p8 Task 9's `CoreSide`), beside a legacy install that keeps running
// until the commit point. Before `reopening` it changes nothing legacy owns: no legacy unit, vault path, container or Docker setting.
// The two installs share the compose project `aidenhq`, so before reopen only `postgres` and `kernel` are ever named (never a bare
// `up`, `stop` or `down`, never `--remove-orphans`), Docker's daemon.json is left alone (its runsc runtime is legacy's computers'),
// and the vault is the new core's own (`aidenhq-core-vault*`) without Docker requiring it yet.
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CoreManifest, type UpdaterState } from "./decide.ts";
import { type Connections } from "./decide-cutover.ts";
import { HEADER, PROJECT, type Paths, UID } from "./compose.ts";
import { type Exec, writeWhole } from "./host.ts";
import type { LegacyHost, LegacyMounts } from "./legacy-host.ts";
import type { Host } from "./run.ts";
import type { StateStore } from "./state.ts";

/** The cutover's working paths (the argv contract with the importer). The kernel container mounts `<data>/kernel` and the vault
 * view at the same paths, so each is the same inside and out. */
export type CutoverPaths = {
  /** Working directory, owned by the kernel's uid after each staging. */
  dir: string;
  /** The staged legacy root every held-kernel verb reads (`--from`). */
  staged: string;
  next: string;
  /** Staged runner logs, kept across stagings (a file already copied whole is not copied again). */
  logs: string;
  /** `<schema>.sql` per legacy `app_*` schema. */
  ddl: string;
  connections: string;
  /** Legacy's vault files, copied into the new (encrypted) vault view for the tail stage, which removes them. */
  vault: string;
};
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
  /** `aidenhq <args>` on `release`'s image (the argv contract with the importer): `import --stage-copy` and `import --check` as a
   * one-shot with legacy mounted read-only, run as the checkout's owner; every other verb in the held kernel's container. The
   * legacy warehouse is named by `AIDENHQ_LEGACY_WAREHOUSE_URL` in the environment (never argv: it carries a password). Its output,
   * or a throw naming the verb. */
  kernel(args: string[], release: CoreManifest): Promise<string>;
  /** Where the importer reads and writes (`--from`, `--ddl`, `--runner-logs`, `--connections`, `--legacy-vault`). */
  readonly cutoverPaths: CutoverPaths;
  /** The operator's connections map, written where the importer reads it (again before each stage: a discard removes it). */
  connections(map: Connections): Promise<void>;
  /** A fresh staged copy of what the import reads (`import --stage-copy` as legacy's owner), handed to the kernel's uid and swapped in. */
  stage(release: CoreManifest): Promise<void>;
  /** Legacy's vault files copied into the new vault's view for the tail stage (copied, never moved). */
  legacyVault(from: string): Promise<void>;
  /** The staged copies removed. */
  unstage(): Promise<void>;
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
  const dir = join(paths.data, "kernel", "cutover");
  return { dir, staged: join(dir, "legacy"), next: join(dir, "legacy.next"), logs: join(dir, "runner-logs"), ddl: join(dir, "warehouse-ddl"), connections: join(dir, "connections.json"), vault: join(paths.secrets, "cutover-legacy") };
}

/** The file in the core's data directory that names the cutover attempt that laid it out. */
export const LAYOUT_MARK = "cutover-layout";
const WAREHOUSE_ENV = "AIDENHQ_LEGACY_WAREHOUSE_URL";
const POLL_MS = 2_000;
const LEGACY_NETWORK = "legacy_warehouse";
// The tools a legacy host already has: the cutover installs no package (the host's own pins stay as legacy set them).
const NEEDED = ["docker", "gocryptfs", "systemd-creds", "runsc", "mountpoint"];

export type CoreSideDeps = {
  paths: Paths;
  exec: Exec;
  /** The release Host (its compose prefix is this install's base file) and the render it writes before anything starts. */
  host: Pick<Host, "pull" | "migrate" | "prepared" | "ready" | "open" | "up" | "disk"> & { render(release: CoreManifest): Promise<void>; installProfiles(): Promise<void>; applyDaemonConfig(runscPath: string): Promise<boolean> };
  setup: { dirs(): void; vault(v: { docker?: boolean }): Promise<unknown>; dockerCaps(): Promise<void>; dockerNeedsVault(): Promise<void>; unit(bin: string, start: boolean): Promise<void> };
  /** postgres.env, kernel.env and the vault's generated secrets, except `skip`. */
  seed(skip: readonly string[]): void;
  legacy: Pick<LegacyHost, "mounts" | "warehouseAccess">;
  /** The updater's own state: `adopt` records the release as running there. */
  store: Pick<StateStore, "write">;
  stateDir: string;
  verifyRoute(): Promise<{ ok: true } | { ok: false; hop: string }>;
  /** Where the updater service runs from, and this process's own binary (copied there when it is missing). */
  bin: string;
  self: string;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
};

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
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 400)}`);
    return r;
  };
  const owner = (path: string, uid: number, gid: number) => ok(["chown", "-R", `${uid}:${gid}`, path], `handing ${path} to ${uid}`);
  // Only the release's own services, by name: the project also holds legacy's containers.
  const named = async (verb: string[], what: string) => {
    if (existsSync(composeFile)) await ok([...compose, ...verb, "postgres", "kernel"], what);
  };

  /** A verb on the release image with legacy mounted read-only, run as the checkout's owner: no database, no kernel. */
  async function oneShot(release: CoreManifest, args: string[], o: { rw?: string[]; ro?: string[]; warehouse: boolean }) {
    const m: LegacyMounts = await d.legacy.mounts();
    const wh = o.warehouse ? await d.legacy.warehouseAccess() : null;
    const ro = [m.root, ...(m.instance ? [m.instance] : []), ...(m.logs ? [m.logs] : []), ...(o.ro ?? [])];
    const image = release.images.aidenhq;
    if (!image) throw new Error(`${release.release} pins no kernel image`);
    const argv = [
      "docker", "run", "--rm", "--user", `${m.uid}:${m.gid}`, "--network", wh ? wh.network : "none", "--security-opt", "no-new-privileges",
      ...ro.flatMap((p) => ["-v", `${p}:${p}:ro`]),
      ...(o.rw ?? []).flatMap((p) => ["-v", `${p}:${p}`]),
      ...(wh ? ["-e", WAREHOUSE_ENV] : []),
      image, ...args,
    ];
    return (await ok(argv, `aidenhq ${args.slice(0, 2).join(" ")}`, wh ? { env: { [WAREHOUSE_ENV]: wh.url } } : {})).out;
  }

  const vaultFile = (name: string) => join(paths.secrets, name);

  async function kernel(args: string[], release: CoreManifest): Promise<string> {
    if (args[0] === "import" && args.includes("--stage-copy")) {
      const to = args[args.indexOf("--to") + 1] ?? "";
      const logs = args[args.indexOf("--logs-to") + 1] ?? "";
      return oneShot(release, args, { rw: [to, logs], warehouse: false });
    }
    if (args[0] === "import" && args.includes("--check")) return oneShot(release, args, { ro: [P.connections], warehouse: true });
    // The stages and verify read legacy's warehouse; the URL reaches the kernel only through this child's environment.
    const warehouse = args[0] === "verify" || (args[0] === "import" && args.includes("--stage"));
    const wh = warehouse ? await d.legacy.warehouseAccess() : null;
    const r = await ok([...compose, "exec", "-T", ...(wh ? ["-e", WAREHOUSE_ENV] : []), "kernel", "aidenhq", ...args], `aidenhq ${args.slice(0, 2).join(" ")}`, wh ? { env: { [WAREHOUSE_ENV]: wh.url } } : {});
    return r.out;
  }
  const unstage = () => {
    rmSync(P.dir, { recursive: true, force: true });
    rmSync(P.vault, { recursive: true, force: true });
  };

  return {
    dumps: paths.dumps,
    cutoverPaths: P,

    async disk() {
      return d.host.disk();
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
    // In place, never a rename: a container that mounted the file keeps reading the same inode.
    async vaultWrite(name, text) {
      const fd = openSync(vaultFile(name), "w", 0o600);
      try {
        writeSync(fd, text);
      } finally {
        closeSync(fd);
      }
    },

    async layout(release, attempt) {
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
      await d.host.pull([release.images.postgres, release.images.aidenhq].filter((i): i is string => Boolean(i)));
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

    // Held: it opens only at `open`. A cutover-only override joins it to legacy's warehouse network for the import and verify.
    async startHeld() {
      const wh = await d.legacy.warehouseAccess();
      const doc = { services: { kernel: { networks: ["internal", LEGACY_NETWORK] } }, networks: { [LEGACY_NETWORK]: { external: true, name: wh.network } } };
      writeWhole(override, `${HEADER}${JSON.stringify(doc, null, 2)}\n`);
      await ok([...compose, "-f", override, "up", "-d", "kernel"], "starting the held kernel");
    },

    kernel,

    async connections(map: Connections) {
      mkdirSync(P.dir, { recursive: true });
      writeWhole(P.connections, `${JSON.stringify(map, null, 2)}\n`, 0o644);
    },

    // A fresh copy of what the import reads, made by the release image as legacy's owner, then handed to the kernel's uid and swapped in.
    async stage(release) {
      const m = await d.legacy.mounts();
      rmSync(P.next, { recursive: true, force: true });
      mkdirSync(P.next, { recursive: true, mode: 0o700 });
      mkdirSync(P.logs, { recursive: true, mode: 0o700 });
      await owner(P.next, m.uid, m.gid);
      await owner(P.logs, m.uid, m.gid);
      await kernel(["import", "--stage-copy", "--from", m.root, "--to", P.next, "--logs-to", P.logs, ...(m.logs ? ["--runner-logs", m.logs] : [])], release);
      await owner(P.dir, UID, UID);
      rmSync(P.staged, { recursive: true, force: true });
      renameSync(P.next, P.staged);
    },

    async legacyVault(from) {
      rmSync(P.vault, { recursive: true, force: true });
      mkdirSync(P.vault, { recursive: true, mode: 0o700 });
      await ok(["cp", "-R", "--preserve=mode", `${from}/.`, P.vault], "copying legacy's vault into the new vault");
    },

    unstage: async () => unstage(),

    // Into a scratch database, its `public` renamed, then that one schema into the core's database in one transaction.
    async restorePaperclip(file) {
      const U = '"${POSTGRES_USER:-postgres}"';
      const DB = '"${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"';
      const inPg = (script: string, what: string, x: Parameters<Exec>[1] = {}) => ok([...compose, "exec", "-T", "postgres", "bash", "-o", "pipefail", "-c", script], what, x);
      await inPg(`dropdb -U ${U} --if-exists --force cutover_scratch && createdb -U ${U} cutover_scratch`, "making Paperclip's scratch database");
      await inPg(`pg_restore -U ${U} -d cutover_scratch --no-owner --no-privileges --exit-on-error`, "restoring Paperclip's dump", { stdinFile: file });
      await inPg(`psql -U ${U} -d cutover_scratch -v ON_ERROR_STOP=1 -c 'alter schema public rename to cutover_pc'`, "naming Paperclip's schema");
      await inPg(`{ echo 'drop schema if exists cutover_pc cascade;'; pg_dump -U ${U} --no-owner --no-privileges -n cutover_pc cutover_scratch; } | psql -U ${U} -d ${DB} -v ON_ERROR_STOP=1 -q --single-transaction`, "copying Paperclip's schema into the core");
      await inPg(`dropdb -U ${U} --if-exists --force cutover_scratch`, "dropping Paperclip's scratch database");
    },

    prepared: (ms) => d.host.prepared(ms),
    stop: () => named(["stop"], "stopping the new core"),
    async discard() {
      await named(["rm", "-s", "-f"], "removing the new core's containers");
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
      rmSync(override, { force: true });
      await d.host.up(release);
    },
    open: (release) => d.host.open(release),
    ready: (ms) => d.host.ready(ms),
    verifyRoute: () => d.verifyRoute(),

    async adopt(release, manifestSha256) {
      const at = now().toISOString();
      const state: UpdaterState = { phase: "good", settled: true, to: release, from: null, origin: "cli", manifestSha256, attempt: at, force: false, dumpDue: false, dumped: false, replaced: false, why: null, at };
      await d.store.write(state);
      if (!existsSync(d.bin)) {
        mkdirSync(dirname(d.bin), { recursive: true });
        copyFileSync(d.self, `${d.bin}.tmp`);
        chmodSync(`${d.bin}.tmp`, 0o755);
        renameSync(`${d.bin}.tmp`, d.bin);
      }
      await d.setup.unit(d.bin, true);
    },
  };
}

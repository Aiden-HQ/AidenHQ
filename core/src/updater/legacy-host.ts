// The legacy install as the cutover sees it (plan p8 Task 9): its units, its containers, the freeze, the drain, Paperclip's dump,
// the warehouse's quiesce, and the rollback that starts it again. Nothing here deletes legacy state before `good`, and every
// method is idempotent, so a resumed or repeated step converges. Every method throws on failure; the state machine decides.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { type AppHostFacts, type CiFacts, type ConnectionHostFacts, type LegacyContainer, type LegacyUnit, RUNNER_UNIT, isLegacyUnit } from "./decide-cutover.ts";
import { type Exec, exec as realExec, reason } from "./host.ts";
import { holdLock } from "./state.ts";
import { legacyAppsNode, type LegacyAppsNode, readOptional } from "./apps-node.ts";
import { serveOff, servedRules, type LegacyAddresses, type Served } from "./kept-addresses.ts";

/** `ops/aidenhq-freeze status`: what the drain waits on. */
export const FreezeStatus = z.object({ frozen: z.boolean(), running_jobs: z.number(), running_checks: z.number(), claimed_records: z.number(), event_head: z.number() });
export type FreezeStatus = z.infer<typeof FreezeStatus>;
export type LegacyRecord = { units: LegacyUnit[]; containers: LegacyContainer[] };
/** What a one-shot on the release image mounts read-only, and the user it runs as: the checkout's owner, who can read every legacy
 * store and file (the new core's uid cannot). `instance` is `AIDENHQ_INSTANCE_DIR` from legacy's `.env`; `logs` the runner's job logs;
 * `data` the target of a symlinked `<checkout>/data` (mounted at its own path, so the link resolves inside the container), else null;
 * `notes` the notes vault (`VAULT_DIR` in its `.env`), where the owner may have edited meeting notes by hand. */
/** What a final cutover may remove of legacy (legacy-reclaim.ts decides which and when), as legacy's own settings place it: `scratch`
 * no rollback needs, `rollback` the stores a rollback to legacy would need, and the paths nothing may touch. Unresolved settings
 * stay as written (the guard refuses them). */
export type Leftovers = { home: string; root: string; scratch: string[]; rollback: string[]; volumes: string[]; images: string[]; protect: string[] };
/** A legacy bare repository of org `local` and the folder it is in. */
export type LocalRepo = { name: string; dir: string };
const REPO_NAME = /^[A-Za-z0-9][\w.-]*$/;
export type LegacyMounts = { root: string; uid: number; gid: number; instance: string | null; logs: string | null; data: string | null; notes: string | null };
/** How the held kernel reaches legacy's warehouse: the Docker network it joins and the URL (it carries the password: env only). */
export type WarehouseAccess = { network: string; url: string };
/** Legacy's warehouse Postgres container. A legacy install whose warehouse app was declared but never deployed has none. */
export const isWarehouse = (c: LegacyContainer) => c.project === "app-warehouse" && c.service === "postgres";
/** Whether `checked` found a warehouse: the record's warehouse steps go by it, and a live host that disagrees stops the cutover. */
export const hasWarehouse = (rec: LegacyRecord) => rec.containers.some(isWarehouse);

export interface LegacyHost {
  /** The checkout, its vault and its warehouse container, which the importer reads read-only. */
  readonly root: string;
  vaultDir(): Promise<string>;
  /** Where legacy keeps its data when that is not `<checkout>/data` (`AIDENHQ_DATA_DIR` in its `.env`), resolved; else null. */
  dataElsewhere(): Promise<string | null>;
  /** The warehouse database's default is already read-only (a fresh session there is read-only). */
  warehouseReadOnly(): Promise<boolean>;
  /** Every legacy unit found in either scope (names only, for the unknown-unit check). */
  unitNames(): Promise<string[]>;
  /** The legacy units this cutover manages, with whether each is enabled and active. */
  units(): Promise<LegacyUnit[]>;
  /** Legacy's containers: those of compose files under the checkout (the main project and the `app-*` ones) and the agent computers. */
  containers(): Promise<LegacyContainer[]>;
  sizes(): Promise<{ warehouse: number; paperclip: number; data: number; logs: number; volumes: number }>;
  /** The Docker volumes of the warehouse's compose project, and its data volume by its own name even unlabelled (the data outlives
   * a container taken down). */
  warehouseVolumes(): Promise<string[]>;
  mounts(): Promise<LegacyMounts>;
  /** Legacy's exposure mode (`config/exposure`: local, tailscale, public or cloudflare), or null. */
  exposureMode(): Promise<string | null>;
  /** Legacy's addresses: the board's and the admin listener's origins from its `.env`, and the host's `tailscale serve` rules. */
  addresses(): Promise<LegacyAddresses>;
  /** Legacy's tailnet apps node (`apps-edge`): the old app URLs it served and where its identity is, or null. */
  appsNode(): Promise<LegacyAppsNode | null>;
  /** Legacy's tunnel (cloudflare exposure): its compiled `config/cloudflared.yml`, and its credentials from the vault (read as the checkout's owner). */
  tunnel(): Promise<{ yaml: string; base: string | undefined; credentials(): Promise<string> }>;
  /** After the commit point, legacy's `tailscale serve` rules that `pick` names (where the core's Caddy takes over) turned off; others stay. */
  retireServe(pick: (r: Served) => boolean): Promise<void>;
  /** Legacy's vault as a tar archive written to `file`, read as the checkout's owner (never root: the vault path is in its `.env`). */
  archiveVault(file: string): Promise<void>;
  /** Null when `checked` recorded no warehouse (the importer is then told there is none, `--no-warehouse`); a throw when the host
   * no longer agrees with the record (a warehouse gone, or one come since), so a recorded warehouse is never read as none. */
  warehouseAccess(rec: LegacyRecord): Promise<WarehouseAccess | null>;
  /** The DDL of every `app_*` schema of the warehouse, by the warehouse container's own pg_dump, into `<dir>/<schema>.sql` (the
   * release image has no pg_dump; the importer creates an app schema the new core lacks from it). With no warehouse, `dir` is left empty. */
  dumpAppSchemas(rec: LegacyRecord, dir: string): Promise<void>;
  /** What of the warehouse the import cannot carry (a schema neither `src_*` nor `app_*`, a `src_*` table with no primary key), each
   * dumped whole (custom format) into `dir` as `<name>.dump` by the warehouse's own pg_dump. Answers each file and its size (none
   * without a warehouse). */
  archiveWarehouse(rec: LegacyRecord, dir: string): Promise<{ name: string; file: string; size: number }[]>;
  /** Legacy's apply lock (`data/apply.lock`), taken without waiting and held for the life of this process. */
  lockApply(): Promise<void>;
  /** Legacy `auth.secret`, as it is. */
  authSecret(): Promise<string>;
  freeze(on: boolean): Promise<FreezeStatus>;
  status(): Promise<FreezeStatus>;
  /** Ids of the jobs the legacy kernel holds admitted or running. */
  runningJobs(): Promise<string[]>;
  /** Claimed writes whose executor reports a live wait (legacy writes.ts waitOf: a merge waiting on checks): still settling. */
  claimedWaiting(): Promise<number>;
  /** Legacy's ci module on or off (config/modules.json), its fleet org and other orgs' runner group (instance.yaml settings). */
  ciFacts(): Promise<CiFacts>;
  /** One pass of the CI runners' drain (legacy fleet-pause): every runner unit up whose container runs no job (no `Runner.Worker`)
   * is stopped, never disabled; with `force` the busy ones too. `busy`: the units that had a job. Rollback starts them again. */
  drainRunners(force: boolean): Promise<{ stopped: string[]; busy: string[] }>;
  /** Stops every legacy container that acts on what it reads, keeping the push transports, Paperclip, the warehouse and the agents' computers. */
  stopWriters(): Promise<void>;
  /** Paperclip's database read-only and its other sessions ended (its UI and API take no write the dump would miss), with
   * `image`'s psql; Paperclip is started first if a reboot stopped it. */
  quiescePaperclip(rec: LegacyRecord, image: string): Promise<void>;
  /** Undoes that quiesce with Paperclip stopped (it is left stopped: restarting legacy starts it); a no-op without Paperclip. */
  resetPaperclip(rec: LegacyRecord): Promise<void>;
  /** `pg_dump -Fc` of the quiesced Paperclip database with `image`'s pg_dump, to `file`. */
  dumpPaperclip(rec: LegacyRecord, image: string, file: string): Promise<void>;
  stopPaperclip(rec: LegacyRecord): Promise<void>;
  /** Stops and disables every legacy unit and stops every legacy container (restart policy off, so a reboot does not bring them
   * back) except the warehouse's Postgres, and returns once the legacy kernel's process itself has exited (its unit's main
   * process only signals it to drain). Rollback re-enables exactly what `checked` recorded. */
  stopAllButWarehouse(rec: LegacyRecord): Promise<void>;
  /** With the legacy kernel stopped: ends every job still admitted or running whose process is still that job's run (its process
   * group, as the kernel does); returns their ids. */
  killJobs(): Promise<string[]>;
  /** `default_transaction_read_only = on` for the warehouse database, every other backend ended, no transaction open but ours; a
   * no-op without a warehouse. */
  quiesceWarehouse(rec: LegacyRecord): Promise<void>;
  /** Undoes the quiesce (from a session that is not read-only); a no-op when it was never set. */
  resetWarehouse(rec: LegacyRecord): Promise<void>;
  /** Reopen step (1): every legacy unit disabled and stopped, any queued legacy apply ended, every legacy container (warehouse
   * included) without a restart policy and stopped. */
  disable(rec: LegacyRecord): Promise<void>;
  /** Legacy's apps as the host holds them, names only: each `apps/<app>/<KEY>` file of the vault (listed as its owner) and each
   * volume an app's container mounts (a Docker volume of an `app-<name>` project, or a kube install's `data/apps/.volumes` folder). */
  appHost(): Promise<AppHostFacts>;
  /** Legacy's vault for the dry run's connections plan: its file paths (names only) and where each OAuth token file was signed in
   * (a public address; a token is never read out). */
  connectionFacts(): Promise<ConnectionHostFacts>;
  /** The local code host's bare repositories (org `local`), by name: `<data>/codehost/local/<name>.git`, and the local instance
   * repository legacy kept elsewhere (`AIDENHQ_INSTANCE_REMOTE` for a `local/<name>` `AIDENHQ_INSTANCE_REPO`). */
  localRepos(): Promise<LocalRepo[]>;
  /** `good`: the unit files and the containers go; the data stays until legacy-reclaim.ts removes it. */
  delete(rec: LegacyRecord): Promise<void>;
  leftovers(): Promise<Leftovers>;
  /** The instance checkout's git, as its owner: null when legacy has no instance checkout or it is not a git repository. */
  instanceGit(): Promise<InstanceGit | null>;
  /** Rollback: the units enabled and started, and the containers given back their restart policy and started, exactly as
   * `checked` found them. */
  restore(rec: LegacyRecord): Promise<void>;
}

/** The local modules' commit in the instance repository (local-modules.ts), as the checkout's owner. Each call converges: a commit
 * whose message carries `AidenHQ-Cutover: <attempt>` is this attempt's, found again on a resume, and its revert (carrying
 * `AidenHQ-Cutover-Revert: <attempt>`) is never made twice. */
type InstanceGit = {
  /** The checkout: where legacy's `.env` names it. */
  dir: string;
  head(): Promise<string>;
  /** `files` (paths inside the checkout) copied from `from` (the same paths under it) and committed alone (anything else staged
   * stays staged); the sha it is at, and whether this attempt made a commit. */
  commit(from: string, files: string[], message: string, attempt: string): Promise<{ sha: string; made: boolean }>;
  /** This attempt's commit reverted by a new commit (never a reset), when there is one not reverted yet; whether one was made. */
  revert(attempt: string, message: string): Promise<boolean>;
  /** The checkout's branch pushed to its upstream the way legacy's instance bumps are (the checkout's own credential helper); null without a remote. */
  push(): Promise<string | null>;
};

// The push transports keep running through the freeze (plan "Push sources across the freeze"): their envelopes land in the
// legacy event log, which the tail import carries. Primer's event stream needs its own server and database.
const INGRESS = new Set(["slack-live", "telegram-live", "channel-telegram-telegram", "whatsapp-live", "primer-server", "primer-db", "primer-mcp"]);
// The warehouse's data volume as its compose file names it (modules/warehouse/apps/warehouse/compose.yaml `pgdata`).
const WAREHOUSE_DATA = "app-warehouse_pgdata";
const isPaperclip = (c: LegacyContainer) => c.project === "aidenhq" && c.service === "paperclip";
const isComputer = (c: LegacyContainer) => c.project === "";

/** The warehouse quiesce and its reset, as SQL on the warehouse's own database (named by the session, never quoted by hand). */
export const QUIESCE_SQL = "DO $$BEGIN EXECUTE format('ALTER DATABASE %I SET default_transaction_read_only = on', current_database()); END$$";
export const TERMINATE_SQL = "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()";
export const OPEN_SQL = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND (xact_start IS NOT NULL OR state <> 'idle')";
export const RESET_SQL = "DO $$BEGIN EXECUTE format('ALTER DATABASE %I RESET default_transaction_read_only', current_database()); END$$";
/** The reset's session is never read-only, even when the database's default already is. */
export const WRITABLE_SESSION = "-c default_transaction_read_only=off";
/**
 * Paperclip's reset on its stopped database files, in its own image: Paperclip writes as it boots, so read-only it exits at once
 * and its restart policy loops it, and a database reached through the running app may be gone mid-reset. Its embedded Postgres
 * runs single-user as the files' owner; the session's SET clears the read-only default before the ALTER that resets it.
 */
export const PC_RESET_SH = [
  'db="$PAPERCLIP_HOME/instances/$PAPERCLIP_INSTANCE_ID/db"',
  'bin=$(find / -xdev -path "*/bin/postgres" -type f 2>/dev/null | head -n 1)',
  'test -n "$bin" || { echo "no postgres binary in the Paperclip image" >&2; exit 1; }',
  // Single-user Postgres exits 0 after a failed command: its ERROR line decides.
  'out=$(printf "%s\\n" "SET default_transaction_read_only = off;" "ALTER DATABASE paperclip RESET default_transaction_read_only;" | setpriv --reuid "$(stat -c %u "$db")" --regid "$(stat -c %g "$db")" --clear-groups "$bin" --single -D "$db" paperclip 2>&1) || { echo "$out" >&2; exit 1; }',
  'case "$out" in *ERROR:*|*FATAL:*) echo "$out" >&2; exit 1 ;; esac',
].join("\n");

const DRAIN_KILL_GRACE_MS = 10_000;
// Docker's answer for an id it no longer has.
const GONE = /no such (object|container)/i;
const readJsonFile = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const KERNEL_EXIT_MS = 10 * 60_000;
const PC_PG = ["-h", "127.0.0.1", "-p", "54329", "-U", "paperclip", "-d", "paperclip"];

type LegacyHostOpts = { root: string; exec?: Exec; sleep?(ms: number): Promise<void> };

export function legacyHost(o: LegacyHostOpts): LegacyHost {
  const root = o.root;
  const run = o.exec ?? realExec;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ok = async (argv: string[], what: string, x: Parameters<Exec>[1] = {}) => {
    const r = await run(argv, x);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${reason(r)}`);
    return r;
  };
  // As aidenhq-freeze resolves it: `AIDENHQ_DATA_DIR` in the checkout's .env, relative to the checkout, else `data`.
  const dataDir = () => {
    const env = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
    const set = [...env.matchAll(/^\s*AIDENHQ_DATA_DIR=["']?([^"'\n]*)["']?\s*$/gm)].pop()?.[1]?.trim() || "data";
    return isAbsolute(set) ? set : join(root, set);
  };
  // A symlinked data dir is where the data really is (its size and its place); the reclaim removes the setting's own path.
  const dataSet = dataDir();
  const data = existsSync(dataSet) ? realpathSync(dataSet) : dataSet;
  // The checkout's owner runs the legacy user units, the kernel and its stores.
  let name: string | null = null;
  const userName = async () => (name ??= (await ok(["id", "-nu", String(statSync(root).uid)], "reading the legacy user")).out.trim());
  const ctl = async (scope: LegacyUnit["scope"]) => (scope === "user" ? ["systemctl", "--user", "--machine", `${await userName()}@.host`] : ["systemctl"]);
  // As the kernel's own user: the checkout's code never runs as root, and a root read of its SQLite stores would leave
  // root-owned WAL files it then can't open.
  const asUser = async (argv: string[], what: string) => ok(["runuser", "-u", await userName(), "--", ...argv], what);
  const node = ["node", "--disable-warning=ExperimentalWarning"];
  const kernelDb = join(data, "kernel", "kernel.db");
  const jobs = async () => {
    if (!existsSync(kernelDb)) return [];
    const script = 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.log(JSON.stringify(db.prepare("select id, pid, log from jobs where state in (\'admitted\', \'running\') order by id").all())); db.close();';
    const r = await asUser([...node, "-e", script, kernelDb], "reading the legacy kernel's jobs");
    return z.array(z.object({ id: z.string(), pid: z.number(), log: z.string() })).parse(JSON.parse(r.out));
  };
  // The kernel's own identity check (kernel/src/jobs.ts runAlive): the pid still runs that job's wrapper, never a reused pid.
  const isRun = async (j: { pid: number; log: string }) => j.pid > 1 && (await run(["ps", "-ww", "-o", "args=", "-p", String(j.pid)])).out.includes(`${j.log}.exit`);
  const freezeCli = async (arg: "on" | "off" | "status") => {
    const r = await asUser([...node, join(root, "kernel", "src", "freeze.ts"), arg, data], `the legacy freeze (${arg})`);
    return FreezeStatus.parse(JSON.parse(r.out.trim().split("\n").pop() ?? "{}"));
  };

  const scopes = ["user", "system"] as const;
  async function listNames(scope: LegacyUnit["scope"]): Promise<string[]> {
    const c = await ctl(scope);
    const files = await ok([...c, "list-unit-files", "--no-legend", "--plain", "aidenhq*", "prune-docker*", "prune-runs*"], `listing ${scope} unit files`);
    const loaded = await ok([...c, "list-units", "--all", "--no-legend", "--plain", "aidenhq*", "prune-docker*", "prune-runs*"], `listing ${scope} units`);
    const names = [...files.out.split("\n"), ...loaded.out.split("\n")].map((l) => l.trim().split(/\s+/)[0] ?? "").filter(Boolean);
    return [...new Set(names)];
  }

  // A container is legacy's when a compose file under the checkout made it, or it is an agent computer (no compose project).
  async function containers(): Promise<LegacyContainer[]> {
    const format = ["{{.ID}}", "{{.Names}}", "{{.State}}", '{{.Label "com.docker.compose.project"}}', '{{.Label "com.docker.compose.service"}}', '{{.Label "com.docker.compose.project.config_files"}}'].join("\t");
    const r = await ok(["docker", "ps", "-a", "--no-trunc", "--format", format], "listing containers");
    const out: LegacyContainer[] = [];
    for (const line of r.out.split("\n").filter(Boolean)) {
      const [id = "", cname = "", state = "", project = "", service = "", files = ""] = line.split("\t");
      const ours = files.split(",").some((f) => f.startsWith(`${root}/`)) || (!project && cname.startsWith("aidenhq-computer-"));
      if (ours) out.push({ id, name: cname, project, service, running: state === "running", restart: "" });
    }
    if (!out.length) return out;
    // An ephemeral runner container (`--rm`) may be gone since the listing: it is dropped, never a failure.
    const policies = await run(["docker", "inspect", "--format", "{{.Id}}\t{{.HostConfig.RestartPolicy.Name}}\t{{.HostConfig.RestartPolicy.MaximumRetryCount}}", ...out.map((c) => c.id)]);
    if (policies.code !== 0 && !GONE.test(policies.err)) throw new Error(`reading restart policies failed (exit ${policies.code}): ${reason(policies)}`);
    const policy = new Map<string, string>();
    for (const line of policies.out.split("\n")) {
      const [id, name, retries] = line.split("\t");
      // `--restart` takes on-failure's retry limit after a colon; the other policies have none.
      if (id) policy.set(id, name === "on-failure" && retries && retries !== "0" ? `${name}:${retries}` : (name ?? ""));
    }
    return out.flatMap((c) => (policy.has(c.id) || policies.code === 0 ? [{ ...c, restart: policy.get(c.id) ?? "" }] : []));
  }

  const warehouse = (rec: LegacyRecord) => {
    const w = rec.containers.find(isWarehouse);
    if (!w) throw new Error("legacy has no warehouse Postgres container");
    return w;
  };
  // Inside the warehouse container, as its superuser over the local socket, on its own database.
  const inWarehouse = (rec: LegacyRecord, sql: string, what: string, options = "") =>
    ok(["docker", "exec", ...(options ? ["-e", `PGOPTIONS=${options}`] : []), warehouse(rec).id, "sh", "-c", `psql -v ON_ERROR_STOP=1 -U "\${POSTGRES_USER:-postgres}" -d "\${POSTGRES_DB:-\${POSTGRES_USER:-postgres}}" -tAc '${sql.replaceAll("'", "'\\''")}'`], what);
  // Started (a reboot or reopen step stopped it) and answering before any SQL.
  const warehouseUp = async (rec: LegacyRecord) => {
    const id = warehouse(rec).id;
    await ok(["docker", "start", id], "starting the warehouse");
    for (let i = 0; (await run(["docker", "exec", id, "sh", "-c", 'pg_isready -q -U "${POSTGRES_USER:-postgres}"'])).code !== 0; i++) {
      if (i >= 60) throw new Error("the warehouse did not accept connections within 2 minutes");
      await sleep(2_000);
    }
  };

  // Paperclip's embedded Postgres listens inside its container (ops/compact-stores.sh): reached from `image` on its network.
  const pcRun = (pc: LegacyContainer, image: string, options = "") => ["docker", "run", "--rm", "--network", `container:${pc.id}`, "-e", "PGPASSWORD=paperclip", ...(options ? ["-e", `PGOPTIONS=${options}`] : []), image];
  const inPaperclip = (pc: LegacyContainer, image: string, sql: string, what: string, options = "") => ok([...pcRun(pc, image, options), "psql", "-v", "ON_ERROR_STOP=1", ...PC_PG, "-tAc", sql], what);
  const paperclipUp = async (rec: LegacyRecord, image: string) => {
    const pc = rec.containers.find(isPaperclip);
    if (!pc) throw new Error("legacy has no Paperclip container");
    await ok(["docker", "start", pc.id], "starting Paperclip");
    for (let i = 0; (await run([...pcRun(pc, image), "pg_isready", ...PC_PG])).code !== 0; i++) {
      if (i >= 60) throw new Error("Paperclip's database did not answer within 2 minutes");
      await sleep(2_000);
    }
    return pc;
  };

  // A container listed a moment ago may be gone by now (an ephemeral CI runner removes itself when its job ends): a failed call is
  // made again on the ids still present, and fails only when one of those fails.
  const onPresent = async (argv: string[], ids: string[], what: string) => {
    if (!ids.length) return;
    if ((await run([...argv, ...ids])).code === 0) return;
    const present = new Set((await containers()).map((c) => c.id));
    const left = ids.filter((id) => present.has(id));
    if (left.length) await ok([...argv, ...left], what);
  };
  const stop = (ids: string[]) => onPresent(["docker", "stop"], ids, "stopping legacy containers");
  // A policy is turned off only where there is one: an ephemeral runner's `--rm` container has none, and Docker refuses to set one on it.
  const restartOff = (cs: LegacyContainer[], what: string) => onPresent(["docker", "update", "--restart=no"], cs.filter((c) => c.restart !== "no").map((c) => c.id), what);
  const unitsBy = (rec: LegacyRecord, scope: LegacyUnit["scope"], pick: (u: LegacyUnit) => boolean = () => true) => rec.units.filter((u) => u.scope === scope && pick(u)).map((u) => u.name);
  const envOf = () => (existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "");
  const envValue = (key: string) => [...envOf().matchAll(new RegExp(`^\\s*${key}=["']?([^"'\\n]+)["']?\\s*$`, "gm"))].pop()?.[1]?.trim();
  // As the legacy runner resolves it: `state_dir` in config/runner.yaml, `~` against the user's home, its `logs` inside.
  const home = async () => (await ok(["getent", "passwd", await userName()], "reading the legacy user's home")).out.split(":")[5]?.trim() || join("/home", await userName());
  // A `.env` directory setting as legacy's scripts read it: `~` and `$HOME` are the user's home, a relative one is the checkout's.
  const envDir = async (key: string, fallback: string) => {
    const raw = envValue(key);
    if (!raw) return fallback;
    const dir = raw.replace(/^~(?=\/|$)/, await home()).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, await home());
    return isAbsolute(dir) ? dir : join(root, dir);
  };
  // As the legacy runner reads it (kernel/src/sandbox-config.ts): `runner.yaml` in `AIDENHQ_CONFIG_DIR`, a missing or null key its default.
  const runnerDir = async (key: "state_dir" | "work_dir", fallback: string) => {
    const file = join(await envDir("AIDENHQ_CONFIG_DIR", join(root, "config")), "runner.yaml");
    const doc = z.record(z.string(), z.unknown()).safeParse(existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : null);
    const value = doc.success ? doc.data[key] : undefined;
    if (value !== undefined && value !== null && (typeof value !== "string" || !value)) throw new Error(`${file}: ${key} is not a folder path`);
    const set = typeof value === "string" ? value : fallback;
    return set.startsWith("~/") ? join(await home(), set.slice(2)) : isAbsolute(set) ? set : join(root, set);
  };
  const runnerLogs = async () => join(await runnerDir("state_dir", "~/.local/state/aidenhq-runner"), "logs");
  // As legacy's apply reads it (ops/setup.sh `vault_expand`): `~`, `$HOME` and `${HOME}` stand for the legacy user's home; the .env is
  // never executed, so any other expansion is not resolved (the folder is then not mounted).
  const notesVault = async (raw: string | undefined) => {
    if (!raw) return null;
    const dir = raw.replace(/^~(?=\/|$)/, await home()).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, await home());
    return !dir.includes("$") && isAbsolute(dir) && existsSync(dir) ? dir : null;
  };
  const appsNode = async () => legacyAppsNode(envValue("APPS_URL_BASE"), readOptional(join(data, "apps-edge", "serve", "serve.json")), join(data, "apps-edge", "state"));
  const vaultDir = async () => {
    const env = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
    const set = [...env.matchAll(/^\s*AIDENHQ_SECRETS_DIR=["']?([^"'\n]+)["']?\s*$/gm)].pop()?.[1];
    // A relative setting is the checkout's own (bootstrap.sh makes it there), never the cutover's working directory.
    return set ? (isAbsolute(set) ? set : join(root, set)) : join(await home(), ".config", "aidenhq");
  };

  // Each legacy app's persistent data: the named volumes of its compose project (mounted or not: `down` keeps them), and a kube
  // install's folders under `data/apps/.volumes`, which must be real folders inside it (never a link out of it).
  async function appVolumes(): Promise<AppHostFacts["volumes"]> {
    const out: AppHostFacts["volumes"] = [];
    const app = (project: string) => (/^app-([a-z][a-z0-9-]*)$/.exec(project)?.[1] ?? "");
    // The warehouse's own data is carried by the warehouse steps; a preview's project is `app-<name>-pr-<n>`.
    const ours = (project: string) => app(project) !== "" && project !== "app-warehouse" && !/-pr-\d+$/.test(project);
    const apps = (await containers()).filter((c) => ours(c.project) && !isWarehouse(c));
    if (apps.length) {
      const r = await ok(["docker", "inspect", "--format", "{{json .Mounts}}", ...apps.map((c) => c.id)], "reading the apps' volumes");
      const Mounts = z.array(z.object({ Type: z.string(), Name: z.string().optional(), Destination: z.string() }));
      r.out.split("\n").filter(Boolean).forEach((line, i) => {
        for (const m of Mounts.parse(JSON.parse(line))) if (m.Type === "volume" && m.Name && !out.some((v) => v.name === m.Name)) out.push({ app: app(apps[i]?.project ?? ""), name: m.Name, kind: "volume", target: m.Destination });
      });
    }
    // A volume no container mounts names only its project: it is this checkout's when the project is one of its apps' (a
    // container of it, or an app its compiled registry serves), never another install's of the same name.
    const registry = join(root, "config", "apps.modules.yaml");
    const served = new Set(z.object({ apps: z.array(z.object({ name: z.string() }).loose()).nullable().optional() }).loose().parse((existsSync(registry) ? Bun.YAML.parse(readFileSync(registry, "utf8")) : null) ?? {}).apps?.map((a) => a.name) ?? []);
    const projects = new Set(apps.map((c) => c.project));
    const vols = await ok(["docker", "volume", "ls", "--filter", "label=com.docker.compose.project", "--format", '{{.Name}}\t{{.Label "com.docker.compose.project"}}'], "listing the apps' volumes");
    for (const line of vols.out.split("\n").filter(Boolean)) {
      const [name = "", project = ""] = line.split("\t");
      if (ours(project) && (projects.has(project) || served.has(app(project))) && !out.some((v) => v.name === name)) out.push({ app: app(project), name, kind: "volume", target: null });
    }
    const kube = join(data, "apps", ".volumes");
    const real = existsSync(kube) ? realpathSync(kube) : "";
    for (const name of real ? readdirSync(kube).sort() : []) {
      const m = /^app-([a-z][a-z0-9-]*)_(.+)$/.exec(name);
      const at = join(kube, name);
      if (!m?.[1]) continue;
      if (!lstatSync(at).isDirectory() || dirname(realpathSync(at)) !== real) throw new Error(`${at} is not a folder inside ${kube}: refusing to copy it`);
      out.push({ app: m[1], name: realpathSync(at), kind: "dir", target: null });
    }
    return out.sort((a, b) => (a.app === b.app ? (a.name < b.name ? -1 : 1) : a.app < b.app ? -1 : 1));
  }

  const warehouseVolumes = async () => {
    const r = await ok(["docker", "volume", "ls", "-q", "--filter", "label=com.docker.compose.project=app-warehouse"], "listing the warehouse's volumes");
    const named = (await run(["docker", "volume", "inspect", "-f", "{{.Name}}", WAREHOUSE_DATA])).code === 0 ? [WAREHOUSE_DATA] : [];
    return [...new Set([...r.out.split("\n").map((l) => l.trim()).filter(Boolean), ...named])].sort();
  };
  const kernelRunning = async () => (await run(["pgrep", "-u", await userName(), "-f", join(root, "kernel", "src", "main.ts")])).code === 0;

  return {
    root,
    vaultDir,
    dataElsewhere: async () => {
      const home = join(root, "data");
      return data === (existsSync(home) ? realpathSync(home) : home) ? null : data;
    },
    // Read only: a stopped warehouse is reported (the query fails), never started.
    async warehouseReadOnly() {
      const rec = { units: [], containers: await containers() };
      if (!hasWarehouse(rec)) return false;
      return (await inWarehouse(rec, "show default_transaction_read_only", "reading the warehouse's read-only default")).out.trim() === "on";
    },
    async unitNames() {
      return (await Promise.all(scopes.map(listNames))).flat();
    },
    async units() {
      const out: LegacyUnit[] = [];
      for (const scope of scopes) {
        const c = await ctl(scope);
        // A template (`name@.service`) is not a unit that runs: its instances are.
        for (const n of (await listNames(scope)).filter((n) => isLegacyUnit(n) && !n.includes("@."))) {
          const enabled = (await run([...c, "is-enabled", n])).out.trim() === "enabled";
          // A unit waiting out a refused token in its ExecStartPre (a CI runner) is activating: it runs, and rollback starts it again.
          const active = ["active", "activating", "reloading"].includes((await run([...c, "is-active", n])).out.trim());
          out.push({ name: n, scope, enabled, active });
        }
      }
      return out;
    },
    containers,
    async sizes() {
      const rec = { units: [], containers: await containers() };
      const wh = hasWarehouse(rec) ? Number((await inWarehouse(rec, "select pg_database_size(current_database())", "reading the warehouse size")).out.trim()) : 0;
      const du = async (path: string) => (existsSync(path) ? Number((await ok(["du", "-sb", path], `sizing ${path}`)).out.split(/\s/)[0]) : 0);
      // `data/` includes Paperclip's files: counted twice, the estimate errs on the side of refusing.
      // The apps' Docker volumes are copied too (a kube install's folders are inside `data/` already).
      let volumes = 0;
      for (const v of (await appVolumes()).filter((v) => v.kind === "volume")) volumes += await du((await ok(["docker", "volume", "inspect", "-f", "{{.Mountpoint}}", v.name], `finding ${v.name}`)).out.trim());
      return { warehouse: wh, paperclip: await du(join(data, "paperclip", "instances")), data: await du(data), logs: await du(await runnerLogs()), volumes };
    },
    warehouseVolumes,
    async mounts() {
      const st = statSync(root);
      const set = envValue("AIDENHQ_INSTANCE_DIR");
      const instance = set ? (isAbsolute(set) ? set : join(root, set)) : null;
      const logs = await runnerLogs();
      const notes = await notesVault(envValue("VAULT_DIR"));
      return { root, uid: st.uid, gid: st.gid, instance: instance && existsSync(instance) ? instance : null, logs: existsSync(logs) ? logs : null, // Legacy's data directory as aidenhq-freeze resolves it (`AIDENHQ_DATA_DIR`, a symlinked `data/` followed), when it is not `<root>/data`.
      data: data !== join(root, "data") ? data : null, notes };
    },
    async localRepos() {
      // A real bare repository only: a link is not followed out of legacy's data.
      const bare = (dir: string) => existsSync(dir) && lstatSync(dir).isDirectory() && existsSync(join(dir, "HEAD"));
      const org = join(data, "codehost", "local");
      const found = new Map<string, string>();
      if (existsSync(org))
        for (const e of readdirSync(org, { withFileTypes: true })) {
          const name = e.name.replace(/\.git$/, "");
          if (e.isDirectory() && e.name.endsWith(".git") && REPO_NAME.test(name) && bare(join(org, e.name))) found.set(name, join(org, e.name));
        }
      const instance = /^local\/(.+)$/i.exec(envValue("AIDENHQ_INSTANCE_REPO") ?? "")?.[1];
      const remote = envValue("AIDENHQ_INSTANCE_REMOTE");
      if (instance && REPO_NAME.test(instance) && remote && isAbsolute(remote) && bare(remote)) found.set(instance, remote);
      return [...found].map(([name, dir]) => ({ name, dir })).sort((a, b) => a.name.localeCompare(b.name));
    },
    async leftovers() {
      const h = await home();
      // Only legacy's generation archives: the folder is shared with the drill's own checkpoints.
      const ckpt = await envDir("AIDENHQ_CHECKPOINT_DIR", join(h, "checkpoints"));
      const gens = existsSync(ckpt) && lstatSync(ckpt).isDirectory() ? readdirSync(ckpt).filter((n) => /^gen-[0-9]+$/.test(n)).map((n) => join(ckpt, n)) : [];
      // Legacy's computer images and instance images (keep-labelled, so no prune takes them), by tag.
      const tags = (await ok(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"], "listing images")).out.split("\n").map((l) => l.trim());
      const images = tags.filter((t) => (t.startsWith("aidenhq/computer:") || t.startsWith("aidenhq-local/")) && !t.endsWith(":<none>"));
      const remote = envValue("AIDENHQ_INSTANCE_REMOTE");
      return {
        home: h,
        root,
        scratch: [
          await runnerDir("work_dir", "~/aidenhq-work"),
          await runnerDir("state_dir", "~/.local/state/aidenhq-runner"),
          join(h, ".local", "state", "aidenhq-computers"),
          await envDir("AIDENHQ_SOURCES_DIR", join(h, ".cache", "aidenhq", "sources")),
          join(h, ".local", "bin", "aidenhq-apply"),
          join(h, ".aidenhq", "bin", "disk-guard.sh"),
        ],
        rollback: [dataSet, await envDir("AIDENHQ_STATE_DIR", join(h, ".local", "state", "aidenhq")), ...gens],
        volumes: await warehouseVolumes(),
        images,
        protect: [
          await envDir("AIDENHQ_INSTANCE_DIR", join(h, "aidenhq-instance")),
          join(h, "aidenhq-instance"),
          join(h, "aidenhq-instance.git"),
          ...(remote && isAbsolute(remote) ? [remote] : []),
          await vaultDir(),
          join(h, ".config", "aidenhq"),
          join(h, ".local", "share", "aidenhq"),
          ...[await notesVault(envValue("VAULT_DIR"))].filter((v): v is string => v !== null),
          // A kube install's app folders: the cutover copies only some of them into the new core.
          join(dataSet, "apps", ".volumes"),
        ],
      };
    },
    async exposureMode() {
      const file = join(root, "config", "exposure");
      return existsSync(file) ? readFileSync(file, "utf8").trim() || null : null;
    },
    async addresses() {
      const status = await run(["tailscale", "serve", "status", "--json"]).catch(() => ({ code: 1, out: "" }));
      return { board: envValue("BOARD_LAN_URL"), admin: envValue("AIDENHQ_ADMIN_URL"), served: status.code === 0 ? servedRules(status.out) : [], apps: (await appsNode())?.ports };
    },
    appsNode,
    async tunnel() {
      const file = join(root, "config", "cloudflared.yml");
      if (!existsSync(file)) throw new Error("legacy's config/cloudflared.yml is missing");
      // The zone is the doors' base in legacy's compiled gate config (its `domain` setting).
      const gate = z.object({ doors: z.object({ base: z.string() }).loose().optional() }).loose().catch({}).parse(readJsonFile(join(root, "config", "gate.json")));
      return {
        yaml: readFileSync(file, "utf8"),
        base: gate.doors?.base,
        // The credentials are the tunnel's secret: read as the checkout's owner and handed on, never logged.
        credentials: async () => (await asUser(["cat", join(await vaultDir(), "cloudflared_credentials.json")], "reading legacy's cloudflared credentials")).out,
      };
    },
    async retireServe(pick) {
      const status = await ok(["tailscale", "serve", "status", "--json"], "reading legacy's tailscale serve rules");
      for (const r of servedRules(status.out).filter(pick)) await ok(["tailscale", ...serveOff(r)], `turning off legacy's tailscale serve rule on ${r.port}${r.path === "/" ? "" : r.path}`);
    },
    async appHost() {
      const vault = join(await vaultDir(), "apps");
      // Names only: `find` prints each path below `apps/`, never a file's contents.
      const listed = await asUser(["find", vault, "-mindepth", "2", "-maxdepth", "2", "-type", "f", "-printf", "%P\\n"], "listing legacy's app secrets").catch(() => ({ out: "" }));
      const secrets = listed.out.split("\n").filter((l) => /^[^/]+\/[^/]+$/.test(l)).sort();
      return { secrets, volumes: await appVolumes() };
    },
    async connectionFacts() {
      const vault = await vaultDir();
      const listed = await asUser(["find", vault, "-maxdepth", "4", "-type", "f", "-printf", "%P\\n"], "listing legacy's vault").catch(() => ({ out: "" }));
      const files = listed.out.split("\n").filter(Boolean).sort();
      const endpoints: Record<string, string> = {};
      for (const f of files.filter((f) => /(^|\/)token\.json$/.test(f))) {
        // Only the address leaves this block: the file's other fields stay in the child's output and are dropped here.
        const text = await asUser(["cat", join(vault, f)], `reading ${f}`).then((r) => r.out, () => "");
        try {
          const e: unknown = JSON.parse(text)?.endpoint;
          if (typeof e === "string" && URL.canParse(e)) endpoints[f] = e;
        } catch {
          // Not JSON: the sign-in is reported unreadable at the tail, with the file's name.
        }
      }
      return { files, endpoints };
    },
    async archiveVault(file) {
      const dir = await vaultDir();
      // Created 0600 by root first: the archive holds every secret, and the tar writes into this file, never a new one.
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "", { mode: 0o600 });
      try {
        await ok(["runuser", "-u", await userName(), "--", "tar", "-C", dir, "-cf", "-", "."], "archiving legacy's vault as its owner", { stdoutFile: file });
      } catch (e) {
        rmSync(file, { force: true });
        throw e;
      }
    },
    async warehouseAccess(rec) {
      const w = (await containers()).find(isWarehouse);
      if (!hasWarehouse(rec)) {
        if (w) throw new Error("a legacy warehouse Postgres container appeared after checked found none: run the cutover again to copy it");
        return null;
      }
      if (!w) throw new Error("legacy's warehouse Postgres container, found at checked, is gone");
      const r = await ok(["docker", "inspect", "--format", "{{json .Config.Env}}\t{{json .NetworkSettings.Networks}}", w.id], "reading the warehouse's access");
      const [envText = "[]", netText = "{}"] = r.out.trim().split("\t");
      const env = new Map(z.array(z.string()).parse(JSON.parse(envText)).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)] as const));
      const nets = Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(netText))).sort();
      // The warehouse's own compose network first: the one legacy made for it.
      const network = nets.find((n) => n.startsWith(w.project)) ?? nets[0];
      if (!network) throw new Error("the warehouse is on no Docker network the held kernel could join");
      const user = env.get("POSTGRES_USER") || "postgres";
      // The stock warehouse reads its password from a file (POSTGRES_PASSWORD_FILE): read inside the container, to stdout only.
      const file = env.get("POSTGRES_PASSWORD_FILE");
      const password = file ? (await ok(["docker", "exec", w.id, "cat", file], "reading the warehouse's password file")).out.replace(/\r?\n$/, "") : (env.get("POSTGRES_PASSWORD") ?? "");
      if (!password) throw new Error("the warehouse names no password (POSTGRES_PASSWORD or POSTGRES_PASSWORD_FILE)");
      const db = env.get("POSTGRES_DB") || user;
      const e = encodeURIComponent;
      return { network, url: `postgres://${e(user)}:${e(password)}@${w.name}:5432/${e(db)}` };
    },
    async dumpAppSchemas(rec, dir) {
      if (!hasWarehouse(rec)) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return;
      }
      const listed = await inWarehouse(rec, "select nspname from pg_namespace where nspname ~ '^app_[a-z0-9_]+$' order by 1", "listing the warehouse's app schemas");
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const schema of listed.out.split("\n").map((l) => l.trim()).filter(Boolean)) {
        if (!/^app_[a-z0-9_]+$/.test(schema)) throw new Error(`the warehouse listed ${schema} as an app schema`);
        const partial = join(dir, `${schema}.sql.partial`);
        // The schema name goes in as the script's $0, never spliced into its text.
        await ok(["docker", "exec", warehouse(rec).id, "sh", "-c", 'pg_dump --schema-only --no-owner --no-privileges --schema "$0" -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"', schema], `dumping the DDL of ${schema}`, { stdoutFile: partial });
        renameSync(partial, join(dir, `${schema}.sql`));
      }
    },
    async archiveWarehouse(rec, dir) {
      if (!hasWarehouse(rec)) return [];
      // Quoted as pg_dump's patterns take them: an identifier quoted is matched exactly, wildcards and case included.
      const schemas = await inWarehouse(rec, "select quote_ident(n.nspname) from pg_namespace n where n.nspname !~ '^(src|app)_[a-z0-9_]+$' and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and (n.nspname <> 'public' or exists (select 1 from pg_class c where c.relnamespace = n.oid)) order by 1", "listing the warehouse's other schemas");
      const keyless = await inWarehouse(
        rec,
        "select quote_ident(n.nspname) || '.' || quote_ident(c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname ~ '^src_[a-z0-9_]+$' and not exists (select 1 from pg_constraint k where k.conrelid = c.oid and k.contype = 'p') order by 1",
        "listing the warehouse's tables with no primary key",
      );
      const lines = (out: string) => out.split("\n").map((l) => l.trim()).filter(Boolean);
      const out: { name: string; file: string; size: number }[] = [];
      for (const [flag, name] of [...lines(schemas.out).map((n) => ["--schema", n] as const), ...lines(keyless.out).map((n) => ["--table", n] as const)]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // Readable, and distinct for every identifier: two names that read the same once cleaned keep apart by their hash.
        const file = `${flag.slice(2)}-${name.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\./, "_")}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}.dump`;
        const partial = join(dir, `${file}.partial`);
        // The pattern goes in as the script's $0, never spliced into its text.
        await ok(["docker", "exec", warehouse(rec).id, "sh", "-c", `pg_dump --format=custom ${flag} "$0" -U "\${POSTGRES_USER:-postgres}" -d "\${POSTGRES_DB:-\${POSTGRES_USER:-postgres}}"`, name], `dumping the warehouse's ${name}`, { stdoutFile: partial });
        renameSync(partial, join(dir, file));
        out.push({ name, file, size: statSync(join(dir, file)).size });
      }
      return out;
    },
    async lockApply() {
      // The lock is at the checkout's fixed path whatever the data dir (ops/apply-config.sh).
      mkdirSync(join(root, "data"), { recursive: true });
      holdLock(join(root, "data", "apply.lock"), "a legacy apply is running: wait for it to end, then run the cutover again");
    },
    async authSecret() {
      return readFileSync(join(data, "kernel", "auth", "auth.secret"), "utf8");
    },
    freeze: (on) => freezeCli(on ? "on" : "off"),
    status: () => freezeCli("status"),
    runningJobs: async () => (await jobs()).map((j) => j.id),
    async claimedWaiting() {
      if (!existsSync(kernelDb)) return 0;
      const script = 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.log(db.prepare("select count(*) as n from records where state = \'claimed\' and wait is not null").get().n); db.close();';
      return z.coerce.number().int().parse((await asUser([...node, "-e", script, kernelDb], "reading the legacy kernel's claimed writes")).out.trim());
    },
    async ciFacts() {
      const modules = z.array(z.object({ name: z.string(), enabled: z.boolean() }).loose()).catch([]).parse(readJsonFile(join(root, "config", "modules.json")));
      const set = envValue("AIDENHQ_INSTANCE_DIR");
      const file = set ? join(isAbsolute(set) ? set : join(root, set), "instance.yaml") : null;
      const settings = z.object({ settings: z.record(z.string(), z.unknown()).nullish() }).loose().catch({}).parse(file && existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : {}).settings ?? {};
      const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      return { enabled: modules.some((m) => m.name === "ci" && m.enabled), fleetOrg: text(settings.github_fleet_org) || null, group: text(settings.ci_org_runner_group) };
    },
    async drainRunners(force) {
      const c = await ctl("user");
      const listed = await ok([...c, "list-units", "--all", "--no-legend", "--plain", "aidenhq-ci-runner@*"], "listing the legacy CI runner units");
      const up = listed.out.split("\n").map((l) => l.trim().split(/\s+/)).filter(([u, , active]) => u && RUNNER_UNIT.test(u) && ["active", "activating", "reloading"].includes(active ?? "")).map(([u]) => u ?? "");
      const busy: string[] = [];
      // Only a job starts Runner.Worker; an idle runner has just Runner.Listener. The container is named by ops/ci-runner.sh.
      // A live container Docker can't read counts as busy: its job is never cut on a guess. A vanished one is idle.
      for (const u of up) {
        const top = await run(["docker", "top", u.replace(RUNNER_UNIT, "aidenhq-ci-runner-$1")]);
        if (/Runner\.Worker/.test(top.out) || (top.code !== 0 && !/No such container/i.test(top.err))) busy.push(u);
      }
      const stopped = force ? up : up.filter((u) => !busy.includes(u));
      // A busy unit restarts after its job (Restart=always) and would take another: its own backoff marker (ops/lib/ci-runner-backoff.sh,
      // the minute cap, fresh each round) holds the next start in ExecStartPre, where the next round finds it idle and stops it.
      // Written as the legacy user (the folder is that user's to write, never root's to follow a link in).
      if (!force) {
        const dir = join(data, "ci-runner");
        for (const u of busy) {
          const id = (RUNNER_UNIT.exec(u)?.[1] ?? "").replace(/[^A-Za-z0-9_.@-]/g, "_").slice(0, 100);
          if (id) await asUser(["sh", "-c", 'mkdir -p "$1" && printf "60\\n" > "$1/$2.tmp" && mv -f "$1/$2.tmp" "$1/$2"', "sh", dir, `${id}.backoff`], `holding ${u} after its job`);
        }
      }
      if (stopped.length) await ok([...c, "stop", ...stopped], "stopping legacy CI runner units");
      return { stopped, busy };
    },
    async stopWriters() {
      await stop((await containers()).filter((c) => c.running && !INGRESS.has(c.service) && !isWarehouse(c) && !isPaperclip(c) && !isComputer(c)).map((c) => c.id));
    },
    async quiescePaperclip(rec, image) {
      const pc = await paperclipUp(rec, image);
      await inPaperclip(pc, image, QUIESCE_SQL, "making Paperclip's database read-only", WRITABLE_SESSION);
      for (let i = 0; ; i++) {
        await inPaperclip(pc, image, TERMINATE_SQL, "ending Paperclip's other sessions");
        if (Number((await inPaperclip(pc, image, OPEN_SQL, "reading Paperclip's open sessions")).out.trim()) === 0) return;
        if (i >= 30) throw new Error("Paperclip's database still has open sessions after a minute");
        await sleep(2_000);
      }
    },
    async resetPaperclip(rec) {
      const pc = rec.containers.find(isPaperclip);
      if (!pc) return;
      await stop([pc.id]);
      // Its image, and the home and instance its container runs with (a compose override may set them): --volumes-from copies only mounts.
      const { image, env } = z
        .object({ image: z.string().min(1), env: z.array(z.string()).nullable() })
        .parse(JSON.parse((await ok(["docker", "inspect", "--format", '{"image":{{json .Image}},"env":{{json .Config.Env}}}', pc.id], "reading Paperclip's container")).out));
      const pass = (env ?? []).filter((e) => /^PAPERCLIP_(HOME|INSTANCE_ID)=/.test(e)).flatMap((e) => ["-e", e]);
      await ok(["docker", "run", "--rm", "--network", "none", "--volumes-from", pc.id, ...pass, "--user", "0", "--entrypoint", "sh", image, "-c", PC_RESET_SH], "resetting Paperclip's read-only default");
    },
    async dumpPaperclip(rec, image, file) {
      const pc = await paperclipUp(rec, image);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const partial = `${file}.partial`;
      rmSync(partial, { force: true });
      await ok([...pcRun(pc, image), "pg_dump", ...PC_PG, "-Fc", "--no-owner", "--no-privileges"], "dumping Paperclip", { stdoutFile: partial });
      if (statSync(partial).size === 0) throw new Error("pg_dump of Paperclip wrote nothing");
      renameSync(partial, file);
    },
    async stopPaperclip(rec) {
      await stop(rec.containers.filter(isPaperclip).map((c) => c.id));
    },
    async stopAllButWarehouse(rec) {
      for (const scope of scopes) {
        const names = unitsBy(rec, scope);
        if (names.length) await ok([...(await ctl(scope)), "disable", "--now", ...names], `stopping legacy ${scope} units`);
      }
      // Listed after the units stopped: a runner unit's last container may have gone with it.
      const left = (await containers()).filter((c) => !isWarehouse(c));
      await restartOff(left, "turning legacy restart policies off");
      await stop(left.map((c) => c.id));
      // The unit stops when its wrapper exits; the kernel itself drains its writes first. The tail reads its stores after that.
      for (let waited = 0; await kernelRunning(); waited += 2_000) {
        if (waited >= KERNEL_EXIT_MS) throw new Error("the legacy kernel is still draining after 10 minutes");
        await sleep(2_000);
      }
    },
    async killJobs() {
      const all = await jobs();
      const live = async () => {
        const out: typeof all = [];
        for (const j of all) if (await isRun(j)) out.push(j);
        return out;
      };
      for (const j of await live()) await run(["kill", "-TERM", "--", `-${j.pid}`]);
      await sleep(DRAIN_KILL_GRACE_MS);
      // Checked again before KILL: a group that ended in the grace is never signalled by number again.
      for (const j of await live()) await run(["kill", "-KILL", "--", `-${j.pid}`]);
      return all.map((j) => j.id);
    },
    async quiesceWarehouse(rec) {
      if (!hasWarehouse(rec)) return;
      await warehouseUp(rec);
      await inWarehouse(rec, QUIESCE_SQL, "making the warehouse read-only", WRITABLE_SESSION);
      for (let i = 0; ; i++) {
        await inWarehouse(rec, TERMINATE_SQL, "ending the warehouse's other sessions");
        if (Number((await inWarehouse(rec, OPEN_SQL, "reading the warehouse's open sessions")).out.trim()) === 0) return;
        if (i >= 30) throw new Error("the warehouse still has open sessions after a minute");
        await sleep(2_000);
      }
    },
    async resetWarehouse(recorded) {
      if (!hasWarehouse(recorded)) return;
      // The recorded warehouse while it is there; else the one recreated from its kept volume since `checked` (another id), which rollback must still reach.
      const live = (await containers()).filter(isWarehouse);
      const now = live.find((c) => recorded.containers.some((r) => r.id === c.id)) ?? live[0];
      const rec = now ? { ...recorded, containers: [now] } : recorded;
      await warehouseUp(rec);
      await inWarehouse(rec, RESET_SQL, "resetting the warehouse's read-only default", WRITABLE_SESSION);
    },
    async disable(rec) {
      for (const scope of scopes) {
        const names = unitsBy(rec, scope);
        if (names.length) await ok([...(await ctl(scope)), "disable", "--now", ...names], `disabling legacy ${scope} units`);
      }
      // A legacy apply queued behind the lock this process holds would run once it exits: end it now.
      await ok([...(await ctl("user")), "stop", "aidenhq-apply-*"], "ending queued legacy applies");
      const still = await containers();
      await restartOff(still, "removing legacy restart policies");
      await stop(still.map((c) => c.id));
    },
    async instanceGit() {
      const set = envValue("AIDENHQ_INSTANCE_DIR");
      const dir = set ? (isAbsolute(set) ? set : join(root, set)) : null;
      if (!dir || !existsSync(join(dir, ".git"))) return null;
      const git = async (args: string[], what: string) => (await ok(["runuser", "-u", await userName(), "--", "env", `HOME=${await home()}`, "git", "-C", dir, ...args], what)).out.trim();
      const mine = async (marker: string) => (await git(["log", "-n", "50", "--format=%H", "--fixed-strings", `--grep=${marker}`], "finding the cutover's commit in the instance repository")).split("\n").filter(Boolean);
      // A checkout with no identity of its own commits as the install (a person never authored it).
      const who = async () => ((await run(["runuser", "-u", await userName(), "--", "env", `HOME=${await home()}`, "git", "-C", dir, "config", "user.email"])).code === 0 ? [] : ["-c", "user.name=AidenHQ", "-c", "user.email=aidenhq@localhost"]);
      return {
        dir,
        head: () => git(["rev-parse", "HEAD"], "reading the instance repository's HEAD"),
        async commit(from, files, message, attempt) {
          const marker = `AidenHQ-Cutover: ${attempt}`;
          const [had] = await mine(marker);
          if (had) return { sha: had, made: true };
          // A manifest the owner has edited or added and not committed is never overwritten: that module is left for its import to name.
          const clean: string[] = [];
          for (const f of files) if (!(await git(["status", "--porcelain", "--untracked-files=all", "--", f], `reading ${f}'s state`))) clean.push(f);
          for (const f of clean) {
            await ok(["runuser", "-u", await userName(), "--", "mkdir", "-p", dirname(join(dir, f))], `making ${f}'s folder`);
            await ok(["runuser", "-u", await userName(), "--", "cp", join(from, f), join(dir, f)], `copying ${f} into the instance repository`);
          }
          if (clean.length) await git(["add", "--", ...clean], "adding the ported manifests");
          const changed = clean.length > 0 && (await run(["runuser", "-u", await userName(), "--", "env", `HOME=${await home()}`, "git", "-C", dir, "diff", "--cached", "--quiet", "--", ...clean])).code !== 0;
          if (!changed) return { sha: await git(["rev-parse", "HEAD"], "reading the instance repository's HEAD"), made: false };
          await git([...(await who()), "commit", "-q", "-m", `${message}\n\n${marker}`, "--", ...clean], "committing the ported manifests");
          return { sha: await git(["rev-parse", "HEAD"], "reading the instance repository's HEAD"), made: true };
        },
        async revert(attempt, message) {
          const [sha] = await mine(`AidenHQ-Cutover: ${attempt}`);
          if (!sha || (await mine(`AidenHQ-Cutover-Revert: ${attempt}`)).length) return false;
          try {
            // Only the commit's own files: anything else the owner had staged stays staged, out of the revert.
            const files = (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", sha], "listing the cutover commit's files")).split("\n").filter(Boolean);
            await git(["revert", "--no-commit", sha], "reverting the cutover's commit");
            await git([...(await who()), "commit", "-q", "-m", `${message}\n\nAidenHQ-Cutover-Revert: ${attempt}`, "--", ...files], "committing the revert");
          } catch (e) {
            await run(["runuser", "-u", await userName(), "--", "env", `HOME=${await home()}`, "git", "-C", dir, "revert", "--abort"]);
            throw e;
          }
          return true;
        },
        async push() {
          if (!(await git(["remote"], "listing the instance repository's remotes"))) return null;
          await git(["push", "-q"], "pushing the instance repository");
          return `pushed ${(await git(["rev-parse", "--short", "HEAD"], "reading the instance repository's HEAD"))} to ${(await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], "reading the instance repository's upstream"))}`;
        },
      };
    },
    async delete(rec) {
      const userHome = await home();
      for (const scope of scopes) {
        const c = await ctl(scope);
        const names = unitsBy(rec, scope);
        if (names.length) await run([...c, "disable", "--now", ...names]);
        const dir = scope === "user" ? join(userHome, ".config", "systemd", "user") : "/etc/systemd/system";
        // A template's instances share its one file. The record names only instances that ran (a template is not a unit that
        // runs), so the legacy templates still on the host are found again: a template with no recorded instance keeps its file otherwise.
        const found = (await listNames(scope)).filter((n) => isLegacyUnit(n) && n.includes("@."));
        const templates = new Set([...names.filter((n) => n.includes("@")).map((n) => n.replace(/@[^.]*\./, "@.")), ...found]);
        // Only real folders are walked and only links to the retired template removed: this runs as root in the user's tree.
        const real = (p: string) => existsSync(p) && lstatSync(p).isDirectory();
        for (const t of templates) {
          // The drop-in folder of a retired template (`aidenhq-ci-runner@.service.d`) goes first: once the file is gone a resumed delete no longer finds the template.
          if (real(join(dir, `${t}.d`))) rmSync(join(dir, `${t}.d`), { recursive: true, force: true });
          rmSync(join(dir, t), { force: true });
          // An enabled instance's link in a `.wants` folder would dangle once its template is gone.
          for (const wants of real(dir) ? readdirSync(dir).filter((d) => d.endsWith(".wants") && real(join(dir, d))) : []) {
            for (const link of readdirSync(join(dir, wants))) {
              const at = join(dir, wants, link);
              if (lstatSync(at).isSymbolicLink() && resolve(join(dir, wants), readlinkSync(at)) === join(dir, t)) rmSync(at, { force: true });
            }
          }
        }
        for (const n of names) {
          // An instance has no file of its own, but `systemctl edit` on it leaves a drop-in folder.
          if (real(join(dir, `${n}.d`))) rmSync(join(dir, `${n}.d`), { recursive: true, force: true });
          if (!n.includes("@")) rmSync(join(dir, n), { force: true });
        }
        await ok([...c, "daemon-reload"], `reloading ${scope} units`);
        // A unit that was stopped while it failed (a runner killed mid-job) stays loaded as `not-found failed` once its file is gone, and every
        // health read of the host counts it: its failed state is cleared now that nothing can start it again, and one that stays failed is an error.
        const retired = async () => (await ok([...c, "list-units", "--all", "--no-legend", "--plain", "aidenhq*", "prune-docker*", "prune-runs*"], `listing ${scope} units`)).out.split("\n").map((l) => l.trim().split(/\s+/)).filter(([n]) => n && isLegacyUnit(n));
        const ghosts = await retired();
        if (ghosts.length) await run([...c, "reset-failed", ...ghosts.map(([n]) => n ?? "")]);
        const stuck = (await retired()).filter(([, , active]) => active === "failed").map(([n]) => n);
        if (stuck.length) throw new Error(`legacy ${scope} units are still failed after reset-failed: ${stuck.join(", ")}`);
      }
      await onPresent(["docker", "rm", "-f"], (await containers()).map((c) => c.id), "removing legacy containers");
    },
    async restore(rec) {
      const present = new Set((await containers()).map((c) => c.id));
      for (const c of rec.containers.filter((c) => present.has(c.id) && c.restart && c.restart !== "no")) await ok(["docker", "update", `--restart=${c.restart}`, c.id], `restoring ${c.name}'s restart policy`);
      const start = rec.containers.filter((c) => c.running && present.has(c.id)).map((c) => c.id);
      if (start.length) await ok(["docker", "start", ...start], "starting legacy containers");
      for (const scope of scopes) {
        const c = await ctl(scope);
        const enable = unitsBy(rec, scope, (u) => u.enabled);
        if (enable.length) await ok([...c, "enable", ...enable], `enabling legacy ${scope} units`);
        // A timer's own service (systemd's default pairing, foo.timer runs foo.service) is the timer's to run when the timer is
        // started here: a periodic oneshot caught mid-run (a full SBOM scan) would otherwise hold the rollback until it finished.
        const timed = new Set(unitsBy(rec, scope, (u) => u.active).filter((n) => n.endsWith(".timer")).map((n) => n.slice(0, -".timer".length)));
        const active = unitsBy(rec, scope, (u) => u.active).filter((n) => !(n.endsWith(".service") && timed.has(n.slice(0, -".service".length))));
        if (active.length) await ok([...c, "start", ...active], `starting legacy ${scope} units`);
        // The new core's layout rewrote the `aidenhq_ci` table without legacy's gateway exception; the oneshot unit stays active
        // (RemainAfterExit), so a start alone would never apply legacy's rule again: it is restarted.
        const ciNet = active.filter((u) => u === "aidenhq-ci-net.service");
        if (ciNet.length) await ok([...c, "restart", ...ciNet], "applying legacy's CI firewall again");
      }
    },
  };
}

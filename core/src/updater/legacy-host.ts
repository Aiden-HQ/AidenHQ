// The legacy install as the cutover sees it (plan p8 Task 9): its units, its containers, the freeze, the drain, Paperclip's dump,
// the warehouse's quiesce, and the rollback that starts it again. Nothing here deletes legacy state before `good`, and every
// method is idempotent, so a resumed or repeated step converges. Every method throws on failure; the state machine decides.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type LegacyContainer, type LegacyUnit, isLegacyUnit } from "./cutover-decide.ts";
import { type Exec, exec as realExec } from "./host.ts";
import { holdLock } from "./state.ts";

/** `ops/aidenhq-freeze status`: what the drain waits on. */
export const FreezeStatus = z.object({ frozen: z.boolean(), running_jobs: z.number(), running_checks: z.number(), claimed_records: z.number(), event_head: z.number() });
export type FreezeStatus = z.infer<typeof FreezeStatus>;
export type LegacyRecord = { units: LegacyUnit[]; containers: LegacyContainer[] };

export interface LegacyHost {
  /** The checkout, its vault and its warehouse container, which the importer reads read-only. */
  readonly root: string;
  vaultDir(): Promise<string>;
  /** Every legacy unit found in either scope (names only, for the unknown-unit check). */
  unitNames(): Promise<string[]>;
  /** The legacy units this cutover manages, with whether each is enabled and active. */
  units(): Promise<LegacyUnit[]>;
  /** Legacy's containers: those of compose files under the checkout (the main project and the `app-*` ones) and the agent computers. */
  containers(): Promise<LegacyContainer[]>;
  sizes(): Promise<{ warehouse: number; paperclip: number; data: number }>;
  /** Legacy's apply lock (`data/apply.lock`), taken without waiting and held for the life of this process. */
  lockApply(): Promise<void>;
  /** Legacy `auth.secret`, as it is. */
  authSecret(): Promise<string>;
  freeze(on: boolean): Promise<FreezeStatus>;
  status(): Promise<FreezeStatus>;
  /** Ids of the jobs the legacy kernel holds admitted or running. */
  runningJobs(): Promise<string[]>;
  /** Stops every legacy container that acts on what it reads, keeping the push transports, Paperclip, the warehouse and the agents' computers. */
  stopWriters(rec: LegacyRecord): Promise<void>;
  /** `pg_dump -Fc` of Paperclip's database (started if a reboot stopped it) with `image`'s pg_dump, to `file`. */
  dumpPaperclip(rec: LegacyRecord, image: string, file: string): Promise<void>;
  stopPaperclip(rec: LegacyRecord): Promise<void>;
  /** Stops every legacy unit and container except the warehouse's Postgres (nothing is disabled). */
  stopAllButWarehouse(rec: LegacyRecord): Promise<void>;
  /** With the legacy kernel stopped: ends every job still admitted or running (its process group, as the kernel does); returns their ids. */
  killJobs(): Promise<string[]>;
  /** `default_transaction_read_only = on` for the warehouse database, every other backend ended, no transaction open but ours. */
  quiesceWarehouse(rec: LegacyRecord): Promise<void>;
  /** Undoes the quiesce (from a session that is not read-only); a no-op when it was never set. */
  resetWarehouse(rec: LegacyRecord): Promise<void>;
  /** Reopen step (1): every legacy unit disabled and stopped, every legacy container (warehouse included) without a restart policy and stopped. */
  disable(rec: LegacyRecord): Promise<void>;
  /** `good`: the unit files and the containers go; `data/` stays as the read-only archive. */
  delete(rec: LegacyRecord): Promise<void>;
  /** Rollback: the units enabled and started and the containers started exactly as `checked` found them. */
  restore(rec: LegacyRecord): Promise<void>;
}

// The push transports keep running through the freeze (plan "Push sources across the freeze"): their envelopes land in the
// legacy event log, which the tail import carries. Primer's event stream needs its own server and database.
const INGRESS = new Set(["slack-live", "telegram-live", "channel-telegram-telegram", "whatsapp-live", "primer-server", "primer-db", "primer-mcp"]);
const isWarehouse = (c: LegacyContainer) => c.project === "app-warehouse" && c.service === "postgres";
const isPaperclip = (c: LegacyContainer) => c.project === "aidenhq" && c.service === "paperclip";
const isComputer = (c: LegacyContainer) => c.project === "";

/** The warehouse quiesce and its reset, as SQL on the warehouse's own database (named by the session, never quoted by hand). */
export const QUIESCE_SQL = "DO $$BEGIN EXECUTE format('ALTER DATABASE %I SET default_transaction_read_only = on', current_database()); END$$";
export const TERMINATE_SQL = "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()";
export const OPEN_SQL = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND (xact_start IS NOT NULL OR state <> 'idle')";
export const RESET_SQL = "DO $$BEGIN EXECUTE format('ALTER DATABASE %I RESET default_transaction_read_only', current_database()); END$$";
/** The reset's session is never read-only, even when the database's default already is. */
export const WRITABLE_SESSION = "-c default_transaction_read_only=off";

const DRAIN_KILL_GRACE_MS = 10_000;
const ContainerRow = z.object({ ID: z.string(), Names: z.string(), State: z.string(), Labels: z.string() });

type LegacyHostOpts = { root: string; exec?: Exec; sleep?(ms: number): Promise<void> };

export function legacyHost(o: LegacyHostOpts): LegacyHost {
  const root = o.root;
  const run = o.exec ?? realExec;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const data = join(root, "data");
  const ok = async (argv: string[], what: string, x: Parameters<Exec>[1] = {}) => {
    const r = await run(argv, x);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 400)}`);
    return r;
  };
  // The checkout's owner runs the legacy user units and the kernel's stores.
  const user = () => statSync(root).uid;
  let name: string | null = null;
  const userName = async () => (name ??= (await ok(["id", "-nu", String(user())], "reading the legacy user")).out.trim());
  const ctl = async (scope: LegacyUnit["scope"]) => (scope === "user" ? ["systemctl", "--user", "--machine", `${await userName()}@.host`] : ["systemctl"]);
  // As the kernel's own user: a root read of its SQLite stores would leave root-owned WAL files it then can't open.
  const asUser = async (argv: string[], what: string) => ok(["runuser", "-u", await userName(), "--", ...argv], what);
  const kernelDb = join(data, "kernel", "kernel.db");
  const jobsSql = (sql: string) =>
    asUser(["node", "--disable-warning=ExperimentalWarning", "-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.log(JSON.stringify(db.prepare(${JSON.stringify(sql)}).all())); db.close();`, kernelDb], "reading the legacy kernel's jobs");

  const freezeCli = async (arg: "on" | "off" | "status") => {
    const r = await ok([join(root, "ops", "aidenhq-freeze"), arg], `aidenhq-freeze ${arg}`);
    return FreezeStatus.parse(JSON.parse(r.out.trim().split("\n").pop() ?? "{}"));
  };

  const scopes = ["user", "system"] as const;
  async function listNames(scope: LegacyUnit["scope"]): Promise<string[]> {
    const c = await ctl(scope);
    const files = await ok([...c, "list-unit-files", "--no-legend", "--plain", "aidenhq*", "prune-docker*"], `listing ${scope} unit files`);
    const loaded = await ok([...c, "list-units", "--all", "--no-legend", "--plain", "aidenhq*", "prune-docker*"], `listing ${scope} units`);
    const names = [...files.out.split("\n"), ...loaded.out.split("\n")].map((l) => l.trim().split(/\s+/)[0] ?? "").filter(Boolean);
    return [...new Set(names)];
  }

  // A container is legacy's when a compose file under the checkout made it, or it is an agent computer (no compose project).
  async function containers(): Promise<LegacyContainer[]> {
    const r = await ok(["docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"], "listing containers");
    const out: LegacyContainer[] = [];
    for (const line of r.out.split("\n").filter(Boolean)) {
      const row = ContainerRow.parse(JSON.parse(line));
      const labels = new Map(row.Labels.split(",").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const));
      const files = labels.get("com.docker.compose.project.config_files") ?? "";
      const project = labels.get("com.docker.compose.project") ?? "";
      const ours = files.split(",").some((f) => f.startsWith(`${root}/`)) || (!project && row.Names.startsWith("aidenhq-computer-"));
      if (ours) out.push({ id: row.ID, name: row.Names, project, service: labels.get("com.docker.compose.service") ?? "", running: row.State === "running" });
    }
    return out;
  }

  const warehouse = (rec: LegacyRecord) => {
    const w = rec.containers.find(isWarehouse);
    if (!w) throw new Error("legacy has no warehouse Postgres container");
    return w;
  };
  // Inside the warehouse container, as its superuser over the local socket, on its own database.
  const inWarehouse = (rec: LegacyRecord, sql: string, what: string, options = "") =>
    ok(["docker", "exec", ...(options ? ["-e", `PGOPTIONS=${options}`] : []), warehouse(rec).id, "sh", "-c", `psql -v ON_ERROR_STOP=1 -U "\${POSTGRES_USER:-postgres}" -d "\${POSTGRES_DB:-\${POSTGRES_USER:-postgres}}" -tAc '${sql.replaceAll("'", "'\\''")}'`], what);

  const stop = async (ids: string[]) => {
    if (ids.length) await ok(["docker", "stop", ...ids], "stopping legacy containers");
  };
  const unitsBy = (rec: LegacyRecord, scope: LegacyUnit["scope"], pick: (u: LegacyUnit) => boolean = () => true) => rec.units.filter((u) => u.scope === scope && pick(u)).map((u) => u.name);

  return {
    root,
    async vaultDir() {
      const env = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
      const set = /^\s*AIDENHQ_SECRETS_DIR=["']?([^"'\n]+)["']?\s*$/m.exec(env)?.[1];
      return set ?? join("/home", await userName(), ".config", "aidenhq");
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
          const active = (await run([...c, "is-active", n])).out.trim() === "active";
          out.push({ name: n, scope, enabled, active });
        }
      }
      return out;
    },
    containers,
    async sizes() {
      const rec = { units: [], containers: await containers() };
      const wh = Number((await inWarehouse(rec, "select pg_database_size(current_database())", "reading the warehouse size")).out.trim());
      const du = async (path: string) => (existsSync(path) ? Number((await ok(["du", "-sb", path], `sizing ${path}`)).out.split(/\s/)[0]) : 0);
      // `data/` includes Paperclip's files: counted twice, the estimate errs on the side of refusing.
      return { warehouse: wh, paperclip: await du(join(data, "paperclip", "instances")), data: await du(data) };
    },
    async lockApply() {
      mkdirSync(data, { recursive: true });
      holdLock(join(data, "apply.lock"), "a legacy apply is running: wait for it to end, then run the cutover again");
    },
    async authSecret() {
      return readFileSync(join(data, "kernel", "auth", "auth.secret"), "utf8");
    },
    freeze: (on) => freezeCli(on ? "on" : "off"),
    status: () => freezeCli("status"),
    async runningJobs() {
      if (!existsSync(kernelDb)) return [];
      return z.array(z.object({ id: z.string() })).parse(JSON.parse((await jobsSql("select id from jobs where state in ('admitted', 'running') order by id")).out)).map((j) => j.id);
    },
    async stopWriters(rec) {
      const live = await containers();
      const running = new Set(live.filter((c) => c.running).map((c) => c.id));
      await stop(rec.containers.filter((c) => running.has(c.id) && !INGRESS.has(c.service) && !isWarehouse(c) && !isPaperclip(c) && !isComputer(c)).map((c) => c.id));
    },
    async dumpPaperclip(rec, image, file) {
      const pc = rec.containers.find(isPaperclip);
      if (!pc) throw new Error("legacy has no Paperclip container");
      await ok(["docker", "start", pc.id], "starting Paperclip for its dump");
      const pg = ["-h", "127.0.0.1", "-p", "54329", "-U", "paperclip", "-d", "paperclip"];
      const base = ["docker", "run", "--rm", "--network", `container:${pc.id}`, "-e", "PGPASSWORD=paperclip", image];
      for (let i = 0; (await run([...base, "pg_isready", ...pg])).code !== 0; i++) {
        if (i >= 60) throw new Error("Paperclip's database did not answer within 2 minutes");
        await sleep(2_000);
      }
      mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
      const partial = `${file}.partial`;
      rmSync(partial, { force: true });
      await ok([...base, "pg_dump", ...pg, "-Fc", "--no-owner", "--no-privileges"], "dumping Paperclip", { stdoutFile: partial });
      if (statSync(partial).size === 0) throw new Error("pg_dump of Paperclip wrote nothing");
      renameSync(partial, file);
    },
    async stopPaperclip(rec) {
      await stop(rec.containers.filter(isPaperclip).map((c) => c.id));
    },
    async stopAllButWarehouse(rec) {
      for (const scope of scopes) {
        const names = unitsBy(rec, scope);
        if (names.length) await ok([...(await ctl(scope)), "stop", ...names], `stopping legacy ${scope} units`);
      }
      const live = new Set((await containers()).filter((c) => c.running).map((c) => c.id));
      await stop(rec.containers.filter((c) => live.has(c.id) && !isWarehouse(c)).map((c) => c.id));
    },
    async killJobs() {
      if (!existsSync(kernelDb)) return [];
      const jobs = z.array(z.object({ id: z.string(), pid: z.number() })).parse(JSON.parse((await jobsSql("select id, pid from jobs where state in ('admitted', 'running') order by id")).out));
      const signal = (sig: string) => Promise.all(jobs.filter((j) => j.pid > 1).map((j) => run(["kill", `-${sig}`, "--", `-${j.pid}`])));
      await signal("TERM");
      await sleep(DRAIN_KILL_GRACE_MS);
      await signal("KILL");
      return jobs.map((j) => j.id);
    },
    async quiesceWarehouse(rec) {
      await ok(["docker", "start", warehouse(rec).id], "starting the warehouse");
      await inWarehouse(rec, QUIESCE_SQL, "making the warehouse read-only", WRITABLE_SESSION);
      for (let i = 0; ; i++) {
        await inWarehouse(rec, TERMINATE_SQL, "ending the warehouse's other sessions");
        if (Number((await inWarehouse(rec, OPEN_SQL, "reading the warehouse's open sessions")).out.trim()) === 0) return;
        if (i >= 30) throw new Error("the warehouse still has open sessions after a minute");
        await sleep(2_000);
      }
    },
    async resetWarehouse(rec) {
      const w = rec.containers.find(isWarehouse);
      if (!w) return;
      await ok(["docker", "start", w.id], "starting the warehouse");
      await inWarehouse(rec, RESET_SQL, "resetting the warehouse's read-only default", WRITABLE_SESSION);
    },
    async disable(rec) {
      for (const scope of scopes) {
        const names = unitsBy(rec, scope);
        if (names.length) await ok([...(await ctl(scope)), "disable", "--now", ...names], `disabling legacy ${scope} units`);
      }
      const ids = rec.containers.map((c) => c.id);
      const present = new Set((await containers()).map((c) => c.id));
      const still = ids.filter((id) => present.has(id));
      if (still.length) {
        await ok(["docker", "update", "--restart=no", ...still], "removing legacy restart policies");
        await stop(still);
      }
    },
    async delete(rec) {
      const home = join("/home", await userName());
      for (const scope of scopes) {
        const c = await ctl(scope);
        const names = unitsBy(rec, scope);
        if (names.length) await run([...c, "disable", "--now", ...names]);
        const dir = scope === "user" ? join(home, ".config", "systemd", "user") : "/etc/systemd/system";
        // A template's instances share its one file.
        for (const n of new Set(names.map((n) => n.replace(/@[^.]+\./, "@.")))) rmSync(join(dir, n), { force: true });
        await ok([...c, "daemon-reload"], `reloading ${scope} units`);
      }
      const present = new Set((await containers()).map((c) => c.id));
      const gone = rec.containers.map((c) => c.id).filter((id) => present.has(id));
      if (gone.length) await ok(["docker", "rm", "-f", ...gone], "removing legacy containers");
    },
    async restore(rec) {
      const present = new Set((await containers()).map((c) => c.id));
      const start = rec.containers.filter((c) => c.running && present.has(c.id)).map((c) => c.id);
      if (start.length) await ok(["docker", "start", ...start], "starting legacy containers");
      for (const scope of scopes) {
        const c = await ctl(scope);
        const enable = unitsBy(rec, scope, (u) => u.enabled);
        if (enable.length) await ok([...c, "enable", ...enable], `enabling legacy ${scope} units`);
        const active = unitsBy(rec, scope, (u) => u.active);
        if (active.length) await ok([...c, "start", ...active], `starting legacy ${scope} units`);
      }
    },
  };
}

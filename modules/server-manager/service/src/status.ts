// One sanitized status row per server (spec §8), written at most once per run, after it, and never waited on: a failed publish is logged and skipped so patching works while the warehouse is down.
// The row carries no key, address, user name or package list. The read half lives here too: the fixed argument lists run on a host to answer §5's four questions, and the pure function turning one read pass into a row; nothing a caller sends becomes argv.
import { detect, parseAptConfig, parseOsRelease, parseSimulatedUpgrade, readoutFrom, unattendedUpgrades, type OsRelease, type Readout } from "./apt.ts";
import type { Machine } from "./config.ts";
import type { StatusRow } from "./status-store.ts";
import type { Connection, ExecResult } from "./ssh.ts";
import type { Table } from "@aidenhq/sdk/source-store";

/** The read pass (§5). `apt-get -s upgrade` decides what would upgrade (a held package is not in it); `apt-cache policy` prints sources only when asked about names, so it is asked about exactly those (`policyArgs`). */
export const READ = {
  osRelease: ["cat", "/etc/os-release"],
  simulatedUpgrade: ["apt-get", "-s", "upgrade"],
  holds: ["apt-mark", "showhold"],
  units: ["systemctl", "list-units", "--type=service", "--state=running", "--no-legend", "--plain"],
  // `/` and `/boot` are separate probes: a host without its own `/boot` still answers for `/`, and `df`'s non-zero exit for the missing path is an answer, not a failure.
  diskRoot: ["df", "-Pk", "/"],
  diskBoot: ["df", "-Pk", "/boot"],
  bootId: ["cat", "/proc/sys/kernel/random/boot_id"],
  rebootFlag: ["test", "-f", "/var/run/reboot-required"],
  rebootPkgs: ["cat", "/var/run/reboot-required.pkgs"],
  unattendedUnit: ["systemctl", "is-enabled", "unattended-upgrades"],
  aptConfig: ["apt-config", "dump"],
  // The ESM-apps packages the suite test cannot see (§5); not on every host, so a missing tool is simply no answer.
  securityStatus: ["ubuntu-security-status", "--format", "json"],
} as const;

export function parseDf(text: string): { root_free_gb: number | null; boot_free_gb: number | null } {
  const out: { root_free_gb: number | null; boot_free_gb: number | null } = { root_free_gb: null, boot_free_gb: null };
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6 || f[0] === "Filesystem") continue;
    const avail = Number(f[3]);
    if (!Number.isFinite(avail)) continue;
    const gb = Math.round((avail / 1024 / 1024) * 100) / 100;
    if (f[5] === "/") out.root_free_gb = gb;
    else if (f[5] === "/boot") out.boot_free_gb = gb;
  }
  return out;
}

export type Checked =
  | { ok: true; readout: Readout; fingerprint?: string; first_pinned?: boolean }
  | { ok: false; state: string; detail: string };

const FAILED = "failed";

export function stateOfError(e: unknown): { state: string; detail: string } {
  const name = (e as { name?: string })?.name;
  if (name === "HostKeyChanged") {
    // The presented key is carried as a field, not left to a regex over a truncated message: it is what §10's re-pin names.
    const seen = (e as { seen?: string }).seen;
    const detail = seen ? `the host presented ${seen}: nothing ran` : String((e as Error).message ?? e).slice(0, 300);
    return { state: "host-key-changed", detail };
  }
  const msg = String((e as Error)?.message ?? e);
  if (/login refused/i.test(msg)) return { state: "login-refused", detail: msg.slice(0, 300) };
  if (/no-passwordless-sudo/i.test(msg)) return { state: "no-passwordless-sudo", detail: msg.slice(0, 300) };
  if (/unreachable|timed out|Connection/i.test(msg)) return { state: "unreachable", detail: msg.slice(0, 300) };
  return { state: FAILED, detail: msg.slice(0, 300) };
}

/** One host read pass: the raw answers every consumer (the page's check, a plan, a patch run) turns into a `Readout`. `state` is read only when asked: a plan needs the set, disk and boot ID, not the services, the reboot packages or unattended-upgrades (and has a 30 s deadline). */
export interface Facts {
  os: OsRelease;
  simulated: string;
  policy: string;
  holds: string;
  disk: { root_free_gb: number | null; boot_free_gb: number | null };
  bootId: string;
  rebootFlag: boolean;
  securityStatus?: string;
  state?: { units: string; rebootPkgs: string; unattended: "on" | "off" | "unknown"; unattendedProbe: ExecResult };
}

export async function readFacts(c: Connection, o: { state: boolean }): Promise<Facts | { unsupported: string }> {
  // os-release first, deciding the family before any family-specific command: a Fedora host has no apt-cache, so asking would report `failed` where the answer is `unsupported` (§5).
  const os = parseOsRelease((await c.exec([...READ.osRelease])).stdout);
  const family = detect(os);
  if ("unsupported" in family) return family;
  const simulated = await c.exec([...READ.simulatedUpgrade]);
  const names = [...new Set(parseSimulatedUpgrade(simulated.stdout).map((p) => p.name))].sort();
  // `apt-cache policy` prints sources only when asked about names, so it is asked about exactly those.
  const policy = names.length ? await c.exec(["apt-cache", "policy", ...names]) : { stdout: "" };
  const holds = await c.probe([...READ.holds]);
  // Free space is optional: most cloud images have no separate `/boot` and `df` exits non-zero for it. Each mount is probed alone; one the host didn't answer stays null.
  const dfRoot = await c.probe([...READ.diskRoot]);
  const dfBoot = await c.probe([...READ.diskBoot]);
  const bootId = (await c.exec([...READ.bootId])).stdout.trim();
  const rebootFlag = (await c.probe([...READ.rebootFlag])).code === 0;
  const securityStatus = await c.probe([...READ.securityStatus]);
  const facts: Facts = {
    os, simulated: simulated.stdout, policy: policy.stdout, holds: holds.code === 0 ? holds.stdout : "",
    disk: { root_free_gb: parseDf(dfRoot.stdout).root_free_gb, boot_free_gb: parseDf(dfBoot.stdout).boot_free_gb },
    bootId, rebootFlag, securityStatus: securityStatus.code === 0 ? securityStatus.stdout : undefined,
  };
  if (!o.state) return facts;
  const units = await c.exec([...READ.units]);
  const rebootPkgs = await c.probe([...READ.rebootPkgs]);
  // The effective setting decides: `apt-config dump` shows what APT will do after every drop-in. `systemctl is-enabled` is only the fallback and its exit status is read with its words: enabled is 0, disabled/masked/not-found are non-zero, an absent unit (empty stdout, "not found") is off; any other failure stays unknown, never a false "on".
  const aptConfig = await c.exec([...READ.aptConfig]);
  const unattendedProbe = await c.probe([...READ.unattendedUnit]);
  return { ...facts, state: { units: units.stdout, rebootPkgs: rebootPkgs.code === 0 ? rebootPkgs.stdout : "", unattended: unattendedUpgrades(parseAptConfig(aptConfig.stdout), unattendedProbe), unattendedProbe } };
}

/** The one reading of a pass: what is upgradable (and which of it is security), the services, disk, boot ID and the reboot and unattended-upgrades answers. A pass without `state` reports unattended-upgrades off. */
export function readoutOf(f: Facts): Readout {
  const r = readoutFrom({
    os: f.os, policy: f.policy, simulated: f.simulated, holds: f.holds, units: f.state?.units ?? "",
    rebootRequired: f.rebootFlag || !!f.state?.rebootPkgs.trim(),
    freeRootGb: f.disk.root_free_gb, freeBootGb: f.disk.boot_free_gb, bootId: f.bootId,
    unattendedUpgrades: f.state ? (f.state.unattended === "unknown" ? null : f.state.unattended === "on") : false,
    securityStatus: f.securityStatus,
  });
  if ("unsupported" in r) throw new Error(r.unsupported);
  return r;
}

export async function readHost(c: Connection, pin?: { fingerprint: string; firstPinned: boolean }): Promise<Checked> {
  try {
    const facts = await readFacts(c, { state: true });
    if ("unsupported" in facts) return { ok: false, state: "unsupported", detail: facts.unsupported };
    // §4: every run reports the fingerprint it used, so a pin that is not the one the owner expected is visible in the report.
    return { ok: true, readout: readoutOf(facts), ...(pin ? { fingerprint: pin.fingerprint, first_pinned: pin.firstPinned } : {}) };
  } catch (e) {
    const { state, detail } = stateOfError(e);
    return { ok: false, state, detail };
  }
}

/** The fingerprint a failed read saw when the host presented a different key (§10): the page offers a re-pin only with a key the owner was shown, never from an ssh message's text. */
export function fingerprintOf(checked: { state: string; detail: string }): string | null {
  if (checked.state !== "host-key-changed") return null;
  const m = /presented (SHA256:[A-Za-z0-9+/]{43})/.exec(checked.detail);
  return m ? m[1]! : null;
}

export function rowOf(machine: Machine, checked: Checked, at: string): StatusRow {
  if (!checked.ok) {
    // A changed key's row keeps the presented fingerprint, which the page offers to re-pin (§10); without it the recovery has nothing safe to name.
    const seen = fingerprintOf(checked);
    return { name: machine.name, distro: null, state: checked.state, pending: null, security: null, security_known: null, reboot_needed: null, disk: null, ...(seen ? { fingerprint: seen } : {}), updated_at: at };
  }
  const r = checked.readout;
  return {
    name: machine.name,
    distro: r.distro,
    state: "ok",
    pending: r.upgradable.length,
    security: r.security.length,
    security_known: r.security_known,
    reboot_needed: r.reboot_needed,
    disk: r.disk,
    updated_at: at,
  };
}

export const SERVERS: Table = {
  name: "server",
  key: ["name"],
  cols: {
    name: "text", distro: "text", family: "text", state: "text", pending: "integer", security: "integer", security_known: "boolean",
    reboot_needed: "boolean", root_free_gb: "real", boot_free_gb: "real", boot_id: "text", unattended_upgrades: "boolean",
    security_note: "text", checked_at: "timestamptz",
  },
  tracked: ["state", "pending", "security", "reboot_needed"],
};

export const retireSql = (schema: string) => `DELETE FROM ${schema}.server WHERE NOT (name = ANY($1::text[]))`;

export const DDL = `CREATE TABLE IF NOT EXISTS src_servers.server (
  name text PRIMARY KEY,
  distro text,
  family text,
  state text NOT NULL,
  pending integer,
  security integer,
  security_known boolean,
  reboot_needed boolean,
  root_free_gb real,
  boot_free_gb real,
  boot_id text,
  unattended_upgrades boolean,
  security_note text,
  checked_at timestamptz NOT NULL,
  baseline boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  ingested_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL DEFAULT nextval('src_meta.seq')
);
CREATE INDEX IF NOT EXISTS server_seq ON src_servers.server (seq);
CREATE OR REPLACE VIEW src_servers.servers AS
  SELECT name, distro, family, state, pending, security, security_known, reboot_needed, root_free_gb, boot_free_gb,
    unattended_upgrades, security_note, checked_at, checked_at AS updated_at, baseline, first_seen_at, ingested_at, seq
  FROM src_servers.server;
COMMENT ON VIEW src_servers.servers IS 'One sanitized status row per machine this instance maintains: distro family, state, how many packages are upgradable and how many of those are security updates, whether a reboot is needed, free GB on / and /boot, and when it last checked. No address, user name, key or package list.';
CREATE OR REPLACE VIEW src_servers.fleet AS
  SELECT count(*)::integer AS servers,
    count(*) FILTER (WHERE state = 'ok')::integer AS checked,
    count(*) FILTER (WHERE state <> 'ok')::integer AS failing,
    count(*) FILTER (WHERE reboot_needed)::integer AS reboot_needed,
    coalesce(sum(security), 0)::integer AS security,
    coalesce(sum(pending), 0)::integer AS pending,
    max(checked_at) AS updated_at,
    max(seq) AS seq,
    false AS baseline
  FROM src_servers.server;
COMMENT ON VIEW src_servers.fleet IS 'The whole fleet in one row: how many machines are listed, checked and failing, how many need a reboot, and the totals of security and other upgradable packages. updated_at = when the newest check ran; seq = the newest row it counted, so source_new can follow it like any other view.';
GRANT SELECT ON src_servers.servers, src_servers.fleet TO agents_open;`;

export function publishRow(machine: Machine, checked: Checked, at: string): Record<string, unknown> {
  // A failure publishes its controlled state only: the detail (ssh message, key name, connection detail) is for the owner's check response, never a row every agent with the warehouse may read (§8).
  const r = rowOf(machine, checked, at);
  const readout = checked.ok ? checked.readout : undefined;
  return {
    name: r.name, distro: r.distro, family: readout?.family ?? null, state: r.state, pending: r.pending, security: r.security,
    security_known: r.security_known, reboot_needed: r.reboot_needed, root_free_gb: r.disk?.root_free_gb ?? null, boot_free_gb: r.disk?.boot_free_gb ?? null,
    boot_id: readout?.boot_id ?? null, unattended_upgrades: readout?.unattended_upgrades ?? null, security_note: readout?.security_note ?? null, checked_at: at,
  };
}

type Log = (msg: string, f?: Record<string, unknown>) => void;

/** The warehouse store with the table and views in place, or undefined (logged) when there is no password yet. Loaded lazily: pg is the container's dependency, and a test that imports this file's pure functions never needs it. */
async function warehouse(log: Log, skipped: string) {
  const { SourceStore } = await import("@aidenhq/sdk/source-store");
  const store = SourceStore.fromEnv("servers");
  if (!store) return void log(`no warehouse password yet (warehouse module or warehouse_src_servers_password missing); ${skipped}`);
  await store.migrate(DDL);
  return store;
}

/** Creates the table and the two advertised views at service start (not on a check), so a fresh install has empty `src_servers.servers` and `src_servers.fleet`. A missing password (warehouse off) or any error is logged once and skipped. */
export async function ensureSchema(log: Log): Promise<void> {
  try {
    await warehouse(log, "src_servers not created");
  } catch (e) {
    log("src_servers schema setup failed; the service is unaffected", { err: String((e as Error).message ?? e).slice(0, 200) });
  }
}

/** Publishes one run's rows (at most once per run, after it). `inventory` is every machine the settings list now: a removed machine's row is deleted so the aggregate never counts it. A missing password or any error is logged once and skipped. */
export async function publish(rows: Record<string, unknown>[], inventory: string[], log: Log): Promise<void> {
  if (!rows.length && !inventory.length) return;
  try {
    const store = await warehouse(log, "status not published");
    if (!store) return;
    await store.run("servers", "fleet", async () => {
      let n = 0;
      for (const row of rows) {
        await store.upsert(SERVERS, row, { baseline: false });
        n++;
      }
      await store.pool.query(retireSql(store.schema), [inventory]);
      return n;
    });
  } catch (e) {
    log("status publish failed; the run is unaffected", { err: String((e as Error).message ?? e).slice(0, 200) });
  }
}

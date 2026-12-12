// The Host on a real machine (plan p7 Task 3): docker compose against /opt/aidenhq/compose.yaml. The updater holds no database
// password: the dump, the restore and the schema read all run inside the postgres container, over its own socket. Every method
// throws on failure; the state machine (run.ts) decides what a failure means.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, chownSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { buildCacheCeilingGb, dataRootOf, diskBytesAt, mergeDaemon, replaceOldCap } from "./daemon.ts";
import { CoreManifest } from "./decide.ts";
import { launcherPreparing, releaseDigests } from "./images.ts";
import { pruneBuildCache, reclaim } from "./reclaim.ts";
import { BASELINE_MIGRATION, HELD_APPS_FILE, HELD_APPS_MAX_AGE_MS, HeldApps, errText, readyState, serviceName, until, type ModuleServiceSpec } from "../kinds/index.ts";
import { HEADER, PROJECT, Paths, RESERVED, UID, masterKeyFile, provisionPlan, renderCompose, type Exposure, type Front } from "./compose.ts";
import { composeServices } from "./health.ts";
import { renderCaddy, renderFrontCaddy } from "./caddy.ts";
import { TRUSTED_WEB, freeTailscalePort, trustedOf, type TrustedWeb } from "./trusted-web.ts";
import { PLACED_RESOLV, isModuleServices, placedResolv, placeModuleServices, volumeOwners } from "./module-services.ts";
import { seedMasterKey } from "./seed.ts";
import apparmor from "./profiles/aidenhq-kernel.apparmor" with { type: "text" };
import seccomp from "./profiles/kernel.seccomp" with { type: "text" };
import computerNetScript from "../../launcher/computer-net.sh" with { type: "text" };
import type { Host, Probes, ServerSteps, Stopped } from "./run.ts";
import { writeWhole } from "./durable.ts";
import { checkGeneration, dumpDigest, generationIn, newGeneration, publish, readRecord, sha256File, sweep } from "./dumps.ts";
export { writeWhole };

/** `timedOut` is set only when this process's own timeout killed it: a killed spawn's stderr is empty, so the flag is the only
 *  way a caller can tell a timeout from another failure. */
export type Result = { code: number; out: string; err: string; timedOut?: true };
/** One process to run. `stdinFile` feeds it a file and `stdoutFile` receives its output (a dump is never held in memory). `env` adds
 * variables to the child's environment: a secret a child passes on by name (`docker ... -e NAME`) never appears in any argv. */
/** computer-net.sh's environment for the CI runners' network: legacy aidenhq-ci's values, the ones the launcher checks
 * (launcher/runner.ts CI_NET, a test keeps them equal); no host port, no app bridges. */
export const CI_NET_ENV: Record<string, string> = { NET: "aidenhq-ci", BRIDGE: "ahq-ci", SUBNET: "10.231.4.0/24", GATEWAY: "10.231.4.1", GATEWAY_PORT: "", APP_BRIDGES: "", TABLE: "aidenhq_ci" };
/** The file that says the CI runners' firewall rule was loaded this boot: the launcher starts a runner only while it exists. */
const ciFirewallMarker = (paths: Pick<Paths, "run">) => join(paths.run, "firewall", "ci");
export type Exec = (argv: string[], o?: { stdinFile?: string; stdin?: string; stdoutFile?: string; timeoutMs?: number; env?: Record<string, string> }) => Promise<Result>;

/** Stack frames after an error (`    at foo (/x:1:2)`) carry locations, not the cause: the last non-frame line is the message. */
const withoutStack = (lines: string[]): string => {
  let end = lines.length;
  while (end > 1 && /^\s+at\s/.test(lines[end - 1] ?? "")) end--;
  return lines.slice(0, end).join("\n");
};

/** A failed command's cause in one line: the end of stderr, then the end of stdout (where a check prints its verdict, after the log
 *  on stderr), within `limit` characters. Docker's `level=warning` lines (compose prints those first; a project shared with legacy
 *  lists every legacy container as an orphan), pg_restore's echoed statements and stack frames go; the ends stay, since progress
 *  and logs come first. */
export const reason = (r: Pick<Result, "out" | "err">, limit = 400): string => {
  // pg_restore prints its error, then the whole statement after `Command was:`: the statement goes so the error stays in the tail.
  const flat = (s: string) => withoutStack(s.trim().replace(/\nCommand was: [\s\S]*?(?=\npg_restore: |$)/g, "").split("\n").filter((l) => !/\blevel=warning\b/.test(l))).replace(/\s+/g, " ").trim();
  const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-n)}` : s);
  const err = flat(r.err);
  const out = flat(r.out);
  if (!err || !out) return tail(err || out, limit);
  // Each stream gets half, and what the shorter one leaves over goes to the other.
  const half = Math.floor(limit / 2);
  return `${tail(err, Math.max(half, limit - out.length))} | ${tail(out, Math.max(half, limit - err.length))}`;
};

/** A failed command. The message is one line (the output's end); `detail()` keeps both streams whole for the install log. */
export class CommandFailed extends Error {
  readonly what: string;
  readonly code: number;
  readonly out: string;
  readonly err: string;
  constructor(what: string, r: Result) {
    super(`${what} failed (exit ${r.code}): ${reason(r)}`);
    this.what = what;
    this.code = r.code;
    this.out = r.out.trim();
    this.err = r.err.trim();
  }
  detail(): string {
    return [`${this.what} failed (exit ${this.code})`, this.err && `stderr:\n${this.err}`, this.out && `stdout:\n${this.out}`].filter(Boolean).join("\n");
  }
}

export const failure = (what: string, r: Result): CommandFailed => new CommandFailed(what, r);

export const exec: Exec = async (argv, o = {}) => {
  // `stdin` is fed from memory (an owner's password): no file ever holds it.
  const stdin = o.stdinFile ? Bun.file(o.stdinFile) : o.stdin !== undefined ? new TextEncoder().encode(o.stdin) : "ignore";
  const env = o.env ? { ...process.env, ...o.env } : undefined;
  let started: { exited: Promise<number>; out: Promise<string>; err: Promise<string>; kill(): void };
  try {
    if (o.stdoutFile) {
      const p = Bun.spawn(argv, { stdin, stdout: Bun.file(o.stdoutFile), stderr: "pipe", ...(env ? { env } : {}) });
      started = { exited: p.exited, out: Promise.resolve(""), err: new Response(p.stderr).text(), kill: () => p.kill(9) };
    } else {
      const p = Bun.spawn(argv, { stdin, stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
      started = { exited: p.exited, out: new Response(p.stdout).text(), err: new Response(p.stderr).text(), kill: () => p.kill(9) };
    }
  } catch (e) {
    // A missing executable (no ufw, no tailscale) answers like the shell does: 127.
    return { code: 127, out: "", err: errText(e) };
  }
  let timedOut = false;
  const timer = o.timeoutMs ? setTimeout(() => { timedOut = true; started.kill(); }, o.timeoutMs) : undefined;
  const [out, err, code] = await Promise.all([started.out, started.err, started.exited]);
  clearTimeout(timer);
  return { code, out, err, ...(timedOut ? { timedOut: true as const } : {}) };
};


/** The roles the database names (its owners and grantees, their memberships and settings, to the end of each chain): what a
 * dump records beside it so a restore can recreate them (see `dump`). */
export const ROLES_SQL =
  "with recursive db as (select oid from pg_database where datname = current_database()), named(oid) as (" +
  "select d.refobjid from pg_shdepend d, db where d.refclassid = 1260 and (d.dbid = db.oid or (d.dbid = 0 and d.classid = 1262 and d.objid = db.oid)) " +
  "union select s.setrole from pg_db_role_setting s, db where s.setdatabase = db.oid and s.setrole <> 0 " +
  "union select v.oid from named n join pg_roles nr on nr.oid = n.oid and not nr.rolsuper join pg_auth_members m on n.oid in (m.member, m.roleid), " +
  "lateral (select m.member = n.oid or not exists (select 1 from pg_shdepend s where s.refclassid = 1260 and s.refobjid = m.member) as kept) k, " +
  "lateral (values (case when k.kept and m.member = n.oid then m.roleid when k.kept then m.member end), (case when k.kept then m.grantor end)) v(oid) where v.oid is not null) " +
  "select coalesce(json_agg(r.rolname order by r.rolname), json_build_array()) from named join pg_roles r on r.oid = named.oid";
/** The old encrypted vault's units: the core's own name, and the name earlier cores and legacy gave the same view. */
const VAULT_UNITS = ["aidenhq-core-vault.service", "aidenhq-vault.service"] as const;
const VAULT_UNIT = VAULT_UNITS[0];
/** A path as the kernel sees it: the symlink target when it exists, else the absolute path it names. */
const inodePath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
/** One systemd command line, split by its quoting and backslash rules (not a shell: no expansion). Throws on an unclosed quote. */
const splitExec = (text: string): string[] => {
  const argv: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const ch of text) {
    if (escaped) {
      token += ch;
      escaped = false;
    } else if (ch === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (token) {
        argv.push(token);
        token = "";
      }
    } else {
      token += ch;
    }
  }
  if (quote) throw new Error(`its ExecStart= has an unclosed ${quote} quote`);
  if (escaped) token += "\\";
  if (token) argv.push(token);
  return argv;
};
/** The last `ExecStart=` in a unit, its continuations joined, and the same text kept for a diagnostic. */
const unitExec = (file: string): { argv: string[]; raw: string } => {
  const lines = readFileSync(file, "utf8").split("\n");
  const at = lines.map((line) => line.trimStart().startsWith("ExecStart=")).lastIndexOf(true);
  if (at < 0) throw new Error("it has no ExecStart=");
  const parts: string[] = [];
  for (let i = at; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    const text = i === at ? line.trimStart().slice("ExecStart=".length) : line;
    parts.push(text);
    if (!line.endsWith("\\")) break;
    if (i + 1 === lines.length) throw new Error(`its ExecStart= is not complete: ${parts.join(" ").trim()}`);
  }
  const raw = parts.map((text, i) => (i < parts.length - 1 ? text.replace(/\\\s*$/, "") : text)).join(" ").trim();
  return { argv: splitExec(raw), raw };
};
const assignments = (text: string): [string, string][] => splitExec(text).flatMap((word) => {
  const at = word.indexOf("=");
  return at > 0 ? [[word.slice(0, at), word.slice(at + 1)]] : [];
});
/** The environment systemd gives a unit, for the `${VAR}` words `systemctl show` leaves unexpanded. */
const unitEnvironment = async (name: string, file: string, run: Exec): Promise<Map<string, string>> => {
  const env = new Map<string, string>();
  const unitFiles: string[] = [];
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const text = line.trim();
      if (text.startsWith("Environment=")) for (const [key, value] of assignments(text.slice("Environment=".length))) env.set(key, value);
      else if (text.startsWith("EnvironmentFile=")) unitFiles.push(...text.slice("EnvironmentFile=".length).split(/\s+/).filter(Boolean).map((path) => path.replace(/^-/, "")));
    }
  } catch {
    // An unreadable unit is reported by the ExecStart read that finds no words either.
  }
  // The effective property, drop-ins included, is authoritative over the base unit's words.
  const shown = await run(["systemctl", "show", "-p", "Environment", "--value", name]);
  if (shown.code === 0) for (const [key, value] of assignments(shown.out)) env.set(key, value);
  // systemd applies EnvironmentFile= after Environment=, so the files win; the effective list (drop-ins included) is ordered,
  // and a later file overrides an earlier one.
  const shownFiles = await run(["systemctl", "show", "-p", "EnvironmentFiles", "--value", name]);
  // `--value` prints each path, sometimes followed by systemd's `(ignore_errors=...)` flag: only the paths are files.
  const files = shownFiles.code === 0
    ? shownFiles.out.split(/\s+/).filter(Boolean).map((word) => word.replace(/^-/, "").replace(/\(ignore_errors=[^)]*\)$/, "")).filter((word) => word.startsWith("/"))
    : unitFiles;
  for (const path of files) {
    try {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        const text = line.trim();
        const at = text.indexOf("=");
        if (!text || text.startsWith("#") || at < 1) continue;
        env.set(text.slice(0, at).trim(), text.slice(at + 1).trim().replace(/^(["'])(.*)\1$/, "$2"));
      }
    } catch {
      // An optional environment file that is absent gives systemd an empty value.
    }
  }
  return env;
};
/** systemd's `${VAR}` is one word with the exact value; a word that is only `$VAR` splits its value at whitespace. */
const expandEnv = (argv: string[], env: Map<string, string>): string[] => {
  const out: string[] = [];
  for (const word of argv) {
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(word);
    if (braced) {
      out.push(env.get(braced[1] ?? "") ?? "");
      continue;
    }
    const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(word);
    if (bare) {
      out.push(...(env.get(bare[1] ?? "") ?? "").split(/\s+/).filter(Boolean));
      continue;
    }
    out.push(word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => env.get(key) ?? "").replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, key: string) => env.get(key) ?? ""));
  }
  return out;
};
/** What a vault unit's `ExecStart` says about the view it serves: its words, whether one is the view, and the ciphertext
 *  directory before it. Paths are compared as the kernel sees them, so a trailing slash, quotes or either side of a symlink
 *  still name the same path. A unit whose view words do not resolve is still the holder when `source` (the cipher findmnt says
 *  is mounted at the view) is one of them, whatever spelling the unit wrote for the view. */
type UnitWords = { argv: string[]; raw: string; namesView: boolean; namesSource: boolean; cipher: string | null };
/** The command systemd would run, which has already expanded `%h`, `%S` and `${VAR}` the unit file's text leaves as words. A unit
 *  systemd cannot describe falls back to its file. */
const effectiveExec = async (name: string, file: string, run: Exec): Promise<{ argv: string[]; raw: string }> => {
  const shown = await run(["systemctl", "show", "-p", "ExecStart", "--value", name]);
  if (shown.code === 0) {
    const text = shown.out.trim();
    // `--value` prints one `{ path=... ; argv[]=... ; ignore_errors=... }` per ExecStart, oldest first: the last one is the file's.
    const argvText = [...text.matchAll(/argv\[\]=([\s\S]*?)(?=\s*;\s*(?:ignore_errors|start_time|stop_time|pid|code|status)=)/g)].at(-1)?.[1]?.trim();
    if (argvText) {
      const words = splitExec(argvText);
      const argv = words.some((word) => word.includes("$")) ? expandEnv(words, await unitEnvironment(name, file, run)) : words;
      if (argv.length) return { argv, raw: argvText };
    } else if (text && !text.startsWith("{")) {
      const words = splitExec(text);
      const argv = words.some((word) => word.includes("$")) ? expandEnv(words, await unitEnvironment(name, file, run)) : words;
      if (argv.length) return { argv, raw: text };
    }
  }
  const fromFile = unitExec(file);
  return fromFile.argv.some((word) => word.includes("$")) ? { ...fromFile, argv: expandEnv(fromFile.argv, await unitEnvironment(name, file, run)) } : fromFile;
};
const unitWords = async (unit: { name: string; file: string }, view: string, source: string | null, run: Exec): Promise<UnitWords> => {
  const { argv, raw } = await effectiveExec(unit.name, unit.file, run);
  const words = argv.map(inodePath);
  const viewAt = words.lastIndexOf(inodePath(view));
  const namesSource = source !== null && words.includes(source);
  // gocryptfs takes `[options] <cipher> <view>`: the word before the view is the cipher, or (when its view cannot be
  // resolved) the one before its own last operand; a unit mounted from `source` serves that cipher whichever view it wrote.
  const operands = argv.filter((token) => !token.startsWith("-"));
  const before = viewAt >= 0 ? argv[viewAt - 1] : operands.length > 1 ? operands[operands.length - 2] : undefined;
  const cipher = namesSource ? source : before && !before.startsWith("-") ? inodePath(before) : null;
  return { argv, raw, namesView: viewAt >= 0, namesSource, cipher };
};
/** `findmnt`'s JSON: the fields used to identify the filesystem holding the view. */
const Findmnt = z.object({ filesystems: z.array(z.object({ target: z.string(), fstype: z.string(), source: z.string() })) });
/** How long the old vault's unmount may take before the cutover rolls back, and how often it is checked. */
const UNMOUNT_WAIT_MS = 30_000;
const UNMOUNT_POLL_MS = 200;

const ROLE_NAME = String.raw`(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*)`;
const roleName = (n: string) => (n.startsWith('"') ? n.slice(1, -1).replaceAll('""', '"') : n);
const ROLE_LINE = new RegExp(`^(?:CREATE|ALTER) ROLE (${ROLE_NAME})[ ;]`);
const GRANT_LINE = new RegExp(`^GRANT (.+?) TO (${ROLE_NAME}(?:, ${ROLE_NAME})*)(?: WITH [A-Z ,]+?)?(?: GRANTED BY (${ROLE_NAME}))?;$`);

/** `pg_dumpall --roles-only` made safe to apply on another server: only the roles in `keep` (the ones the dumped database names),
 * so a restore never rewrites another database's logins on a shared cluster; the superuser's own lines left out (the new server
 * has its own, with its own password); each role created only where it does not exist yet (its attributes, password and settings
 * are set either way). A grant is kept when every role it names is kept. A role or grant line it cannot read fails the dump. */
export function restorableRoles(sql: string, keep: ReadonlySet<string>, superuser = "postgres"): string {
  const kept = (n: string) => keep.has(roleName(n)) && roleName(n) !== superuser;
  return sql
    .split("\n")
    .filter((l) => {
      if (/^(CREATE|ALTER) ROLE /.test(l)) {
        const m = ROLE_LINE.exec(l);
        if (!m) throw new Error(`the roles dump has a role line this updater cannot read: ${l.slice(0, 80)}`);
        return kept(m[1] ?? "");
      }
      if (/^GRANT /.test(l)) {
        const m = GRANT_LINE.exec(l);
        if (!m) throw new Error(`the roles dump has a grant this updater cannot read: ${l.slice(0, 80)}`);
        const [, what = "", to = "", by] = m;
        const names = [...(to.match(new RegExp(ROLE_NAME, "g")) ?? []), ...(by ? [by] : []), ...(what.includes(" ON ") ? [] : [what])];
        return names.every((n) => keep.has(roleName(n)));
      }
      return true;
    })
    .map((l) => (/^CREATE ROLE .+;$/.test(l) ? `DO $$ BEGIN ${l} EXCEPTION WHEN duplicate_object THEN NULL; END $$;` : l))
    .join("\n");
}

export type DockerHostOpts = {
  paths?: Paths;
  /** The compose project (default `aidenhq`): it names the network, the migrator and opener containers. Tests use their own. */
  project?: string;
  exec?: Exec;
  /** The compose argv prefix (default: this install's file and project). Tests point it at core/compose.dev.yaml. */
  compose?: string[];
  /** The Postgres container's service and the database to dump (default: the container's own POSTGRES_DB). */
  pg?: { service?: string; db?: string };
  /** What `up` renders: the current exposure, whether the launcher runs, and the foreign-runtime modules the kernel enabled. */
  state(): Promise<{ exposure: Exposure; launcher: boolean; foreignEnabled?: string[]; foreignEnv?: Record<string, Record<string, string>>; moduleServices?: ModuleServiceSpec[]; moduleDoor?: boolean; front?: Front }>;
  /** A module service that was not placed, with the fix (a third-party one on a host without runsc): told to the owner. */
  disabled?(module: string, service: string, reason: string): Promise<void>;
  /** Something the owner must act on (a master key made on an existing install, to be saved): told once by its id. */
  told?(id: string, text: string): Promise<void>;
  /** /etc and root's home (tests point them at temp dirs). */
  etc?: string;
  home?: string;
  /** Where the AppArmor profile lives (default /etc/apparmor.d, so Docker finds it after a reboot); `null` skips AppArmor. */
  apparmorDir?: string | null;
  /** The computers network script (phase 6), run before every `up` when the launcher runs; absent, none. */
  computerNet?: string;
  /** Docker's daemon.json (default /etc/docker/daemon.json). */
  daemonFile?: string;
  /** The wait after a failed pull attempt (default 1 s then 2 s, each with up to 50% jitter); tests replace the sleep. */
  pullBackoff?: (attempt: number) => Promise<void>;
  /** The wait between poll attempts (default `Bun.sleep`); tests replace it so no test waits on wall time. */
  sleep?: (ms: number) => Promise<void>;
  /** The HTTP reads of the board and the apps (default `fetch`). */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?(): number;
  /** What a new dump's record says besides its digests: the release it is the database of (`of` when the caller knows) and the
   *  master key's fingerprint. Absent, the record names `of` (or no release) and no key. */
  recordOf?(of?: CoreManifest): Promise<{ from: CoreManifest | null; key?: string | undefined }>;
  /** After every `up`: what follows a start (the host firewall follows the ports it published). */
  afterUp?(): Promise<void>;
} & Pick<Host, "drain" | "busy"> & Pick<ServerSteps, "verifyRoute" | "selfReplace" | "packages">;

const ident = (s: string) => {
  if (!/^[A-Za-z0-9_]+$/.test(s)) throw new Error(`${s} is not a plain database name`);
  return s;
};
const POLL_MS = 250;
/** The bound on each read taken only for the run's record (stop times, the apps, the first claim): it never holds an update. */
const PROBE_MS = 5_000;
// A dump folder decoded in full by `$1` pg_restore processes at once: its table of contents dealt round-robin into that many lists,
// each restored to /dev/null (which reads and decompresses every data file the list names). An empty database (a fresh install's,
// dumped before its first migration) lists no entry, so no list is written and the unmatched glob stays literal: it is skipped.
const DECODE_SH = `set -eu
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
pg_restore -l /db > "$t/toc"
awk -v n="$1" -v t="$t" '!/^;/ && NF { print > (t "/part." (i++ % n)) }' "$t/toc"
pids=""
for f in "$t"/part.*; do [ -e "$f" ] || continue; pg_restore -L "$f" -f /dev/null /db & pids="$pids $!"; done
fail=0
for p in $pids; do wait "$p" || fail=1; done
exit "$fail"
`;
// The services an update's quiesce leaves running: reserved, with no database login, so none can write what the dump reads.
const FRONT_SERVICES = new Set(["caddy", "front"]);
// A pull is retried this many times in all: a reset partway through a layer is transient, and containerd resumes what it has.
const PULL_ATTEMPTS = 3;
/** The kernel `busy` probe's bound before a package step decides whether sandbox work is live. */
const PACKAGES_BUSY_MS = 5_000;
/** A package run that failed is retried by the idle pass after this long, so an apt outage is not hammered every minute. */
const PACKAGES_RETRY_MS = 60 * 60_000;

/** The old vault's last cutover outcome, for an operator reading the host. */
const SecretsCutoverState = z.object({ state: z.enum(["running", "complete", "failed", "none"]), detail: z.string(), at: z.number() });
type SecretsCutoverState = z.infer<typeof SecretsCutoverState>;
/** Where `tidySecrets` records its outcome. */
const secretsCutoverFile = (paths: Pick<Paths, "opt">) => join(paths.opt, "secrets-cutover.json");
const Services = z.object({ services: z.object({ kernel: z.object({ image: z.string(), environment: z.object({ AIDENHQ_RELEASE: z.string() }) }) }) });

/** A server's Host: every step, its own server-only steps both flat and as `server`, and what only this host's callers use. */
type DockerHost = Host & ServerSteps & { server: ServerSteps; probes: Probes; packagesPending(): boolean; capBuildCache(tight?: boolean): Promise<void>; restoreRoles(): Promise<void>; stopServices(): Promise<string[]>; startApps(ids: string[]): Promise<string[]>; pendingApps(): string[]; rememberApps(ids: string[]): Promise<string[]>; forgetApps(): Promise<void>; restoreApps(ids: string[], dbRestored: boolean): Promise<string[]>; withAppsStopped(fn: (restored: () => void) => Promise<void>): Promise<string[]>; installProfiles(): Promise<void>; render(release: CoreManifest, x?: { provision?: boolean }): Promise<void>; bootstrap(release: CoreManifest): Promise<void>; networkUp(): Promise<{ ci: boolean }>; rerender(e: Exposure, foreignEnabled?: string[], foreignEnv?: Record<string, Record<string, string>>, moduleServices?: ModuleServiceSpec[]): Promise<void>; joinModuleNetworks(): Promise<void>; reconcilePlacement(): Promise<void>; applyDaemonConfig(runscPath: string): Promise<boolean>; /** The modules' web services the last render published. */ published(): TrustedWeb[] };

/** The Host, plus `installProfiles` (what `up` does first), which the worker-boundary test calls on its own. */
export function dockerHost(o: DockerHostOpts): DockerHost {
  const paths = o.paths ?? Paths;
  const run = o.exec ?? exec;
  // Until this process renders, what the compose file on disk publishes (an updater restart renders nothing).
  let published: TrustedWeb[] | undefined;
  const now = o.now ?? (() => Date.now());
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const get = o.fetch ?? fetch;
  // The app boxes this process's last `resumeApps` started again: the ones `probes.apps` reads.
  let resumed: string[] = [];
  // The board's `/ready` through Caddy's loopback site (127.0.0.1:3121, in every mode): what a browser reaches, not only the kernel.
  const board = async (timeoutMs = 5_000) => {
    let r = { status: 0, body: "no answer" };
    try {
      const x = await get("http://127.0.0.1:3121/ready", { redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, timeoutMs))) });
      r = { status: x.status, body: (await x.text()).trim() };
    } catch (e) {
      // A reply cut short is no answer too (the reply names why): the wait reads again.
      r = { status: 0, body: errText(e) };
    }
    return { ...r, state: readyState(r.status, r.body) };
  };
  const composeFile = join(paths.opt, "compose.yaml");
  const CaddyPorts = z.object({ services: z.object({ caddy: z.object({ ports: z.array(z.string()).optional() }).loose().optional() }).loose() }).loose();
  const publishedOnDisk = (): TrustedWeb[] => {
    let ports: string[] = [];
    try {
      ports = CaddyPorts.safeParse(Bun.YAML.parse(readFileSync(composeFile, "utf8"))).data?.services.caddy?.ports ?? [];
    } catch {
      // No file or an unreadable one: nothing is known to be published, and the next render writes it again.
    }
    return TRUSTED_WEB.filter((t) => ports.some((p) => p.endsWith(`:${t.port}`)));
  };
  const project = o.project ?? PROJECT;
  const compose = o.compose ?? ["docker", "compose", "-p", project, "-f", composeFile];
  const network = `${project}_internal`;
  const MIGRATOR = `${project}-migrate`;
  const OPENER = `${project}-open`;
  const pgService = o.pg?.service ?? "postgres";
  const dbName = o.pg?.db ? ident(o.pg.db) : undefined;
  // The dump and restore run in a one-off container of the Postgres container's own image, in its network namespace (loopback, as
  // its health check) and with the dump's folder mounted: `pg_dump -Fd -j` writes a folder and `pg_restore -j` reads one, which
  // `compose exec`'s pipes cannot carry. One name per dumps folder: a killed updater's leftover is removed before the next.
  const PGTOOL = `${project}-pgtool-${createHash("sha256").update(paths.dumps).digest("hex").slice(0, 8)}`;
  const JOBS = Math.max(1, Math.min(8, availableParallelism()));
  // The size of the filesystem Postgres's data lives on (Postgres's WAL limits follow it); unknown reads as the defaults.
  const dataFsBytes = (): number | undefined => {
    try {
      const s = statfsSync(paths.data);
      return s.blocks * s.bsize;
    } catch {
      return undefined;
    }
  };
  const backoff = o.pullBackoff ?? ((attempt: number) => new Promise<void>((r) => setTimeout(r, 2 ** (attempt - 1) * 1_000 * (1 + Math.random() * 0.5))));

  const ok = async (argv: string[], what: string, x: Parameters<Exec>[1] = {}) => {
    const r = await run(argv, x);
    if (r.code !== 0) throw failure(what, r);
    return r;
  };
  // Inside the postgres container, as its own superuser over the local socket: the updater never sees a password.
  // The image's own defaults: the user is POSTGRES_USER (postgres), the database POSTGRES_DB (the user's name).
  const DB = dbName ? `"${dbName}"` : '"${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"';
  const USER = '"${POSTGRES_USER:-postgres}"';
  const inPg = (script: string, what: string, x: Parameters<Exec>[1] = {}) => ok([...compose, "exec", "-T", pgService, "sh", "-c", script], what, x);
  // The Postgres container, its image and its login (from its own environment), for `pgTool`.
  const PgContainer = z.array(z.object({ Image: z.string(), Config: z.object({ Env: z.array(z.string()).nullable().optional() }).loose() }).loose()).min(1);
  const pgTarget = async () => {
    const id = (await ok([...compose, "ps", "-q", pgService], "finding the Postgres container")).out.trim().split("\n")[0] ?? "";
    if (!id) throw new Error("the Postgres container is not running");
    const [c] = PgContainer.parse(JSON.parse((await ok(["docker", "inspect", id], "inspecting the Postgres container")).out));
    const env = new Map((c?.Config.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)] as const));
    const user = env.get("POSTGRES_USER") || "postgres";
    return { id, image: c?.Image ?? "", user, password: env.get("POSTGRES_PASSWORD") ?? "", db: dbName ?? (env.get("POSTGRES_DB") || user) };
  };
  const stopPgTool = async () => {
    await run(["docker", "rm", "-f", PGTOOL]);
  };
  /** `script` under sh in the one-off Postgres tool container, as this process's user (its files are this updater's to fsync,
   *  hash and delete), with `mounts` and libpq's PG* variables set to the database's login. */
  const pgTool = async (mounts: string[], script: string, what: string, args: string[] = []) => {
    const t = await pgTarget();
    await stopPgTool();
    const user = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
    return ok(
      ["docker", "run", "--rm", "--name", PGTOOL, "--network", `container:${t.id}`, "--user", user, "--security-opt", "no-new-privileges", "-e", "PGHOST=127.0.0.1", "-e", "PGUSER", "-e", "PGPASSWORD", "-e", "PGDATABASE", ...mounts.flatMap((m) => ["-v", m]), "--entrypoint", "sh", t.image, "-c", script, "sh", ...args],
      what,
      { env: { PGUSER: t.user, PGPASSWORD: t.password, PGDATABASE: t.db } },
    );
  };

  // The kernel's profiles are loaded before any `up`: the AppArmor profile (and again by apparmor.service at boot, from
  // /etc/apparmor.d) and the seccomp file the rendered compose names.
  async function loadProfiles() {
    writeWhole(join(paths.opt, "kernel-seccomp.json"), seccomp);
    await loadApparmor();
  }

  async function loadApparmor() {
    if (o.apparmorDir === null) return;
    const dir = o.apparmorDir ?? "/etc/apparmor.d";
    const parser = await run(["apparmor_parser", "--version"]);
    if (parser.code !== 0) return;
    // `userns` is an AppArmor 4 rule: an older parser rejects the whole profile over it.
    const major = Number(/version (\d+)\./.exec(parser.out)?.[1] ?? 0);
    const text = major >= 4 ? apparmor : apparmor.replace(/^abi .*\n/m, "").replace(/^ *userns,\n/m, "");
    writeWhole(join(dir, "aidenhq-kernel"), text);
    await ok(["apparmor_parser", "-r", "-W", join(dir, "aidenhq-kernel")], "loading the kernel's AppArmor profile");
  }

  async function services(): Promise<string[]> {
    const r = await ok([...compose, "config", "--services"], "listing the compose services");
    return r.out.split("\n").map((s) => s.trim()).filter(Boolean);
  }

  // The computers network and its firewall rule (core/launcher/computer-net.sh, carried inside this binary): before every `up`, at every
  // install and upgrade, and when the updater service starts, so a reboot or a Docker restart gets the rule back. Idempotent.
  async function networkUp(): Promise<{ ci: boolean }> {
    const script = o.computerNet ?? join(paths.opt, "computer-net.sh");
    if (!o.computerNet) writeWhole(script, computerNetScript, { mode: 0o755 });
    await ok(["bash", script], "the computers network");
    // The CI runners' network (legacy aidenhq-ci's values, so a migrated host's is adopted): nothing on the host open to it, no app
    // rules. Its own failure stops only the runners: the marker the launcher starts a runner by is written only once the rule is in
    // place this boot (/run is a tmpfs), and every runner container, started or only created, is removed.
    const marker = ciFirewallMarker(paths);
    rmSync(marker, { force: true });
    const ci = await run(["bash", script], { env: CI_NET_ENV });
    if (ci.code === 0) {
      mkdirSync(dirname(marker), { recursive: true });
      writeWhole(marker, "ok\n");
      return { ci: true };
    }
    console.error(`updater: the CI runners' network did not come up (${(ci.err || ci.out).trim().slice(0, 300)}); no runner starts until it does`);
    const ps = await run(["docker", "ps", "-aq", "--filter", "label=aidenhq.kind=runner"]);
    const ids = ps.out.split("\n").filter(Boolean);
    const rm = ids.length ? await run(["docker", "rm", "-f", ...ids]) : { code: 0, err: "" };
    if (ps.code !== 0 || rm.code !== 0) console.error("updater: the CI runners could not be removed", ps.err, rm.err);
    return { ci: false };
  }

  // Make the master key on an install that has none, provision the secrets and the container-mounted files, learn the workspace an
  // adapter needs, write the compose file and the manifest it is for. `provision: false` before the database is migrated (a clean host).
  async function render(release: CoreManifest, exposure: Exposure, enabled: string[], launcher: boolean, front: Front | undefined, env: Record<string, Record<string, string>> = {}, modules: ModuleServiceSpec[] = [], seen?: boolean, provision = true) {
    seedMasterKey(paths);
    const plan = provisionPlan(release, enabled);
    if (provision) {
      const kernelImage = release.images.aidenhq;
      if (!kernelImage) throw new Error(`${release.release} pins no kernel image`);
      const files = [...(plan.generated.length ? ["--generate", plan.generated.join(",")] : []), ...(plan.empty.length ? ["--empty", plan.empty.join(",")] : []), ...(plan.shared.length ? ["--shared", plan.shared.join(",")] : []), ...(plan.identity ? ["--identity-keys"] : [])];
      const key = masterKeyFile(paths);
      // Only once the old encrypted vault is gone from the folder is anything there a copy (`--prune`).
      const prune = (await run(["mountpoint", "-q", paths.secrets])).code !== 0 ? ["--prune"] : [];
      await ok(["docker", "run", "--rm", "--user", `${UID}:${UID}`, "--network", network, "--env-file", join(paths.opt, "kernel.env"), "-e", `AIDENHQ_SECRETS=${paths.secrets}`, "-e", `AIDENHQ_MASTER_KEY_FILE=${key}`, "-v", `${paths.secrets}:${paths.secrets}`, "-v", `${key}:${key}:ro`, kernelImage, "provision", ...(plan.gate ? ["--gate"] : []), ...files, ...prune, ...plan.adapters], "provisioning the vault files");
    }
    for (const v of volumeOwners(release, enabled)) await ownVolume(release, v);
    const workspace = plan.adapters.length ? await workspaceId() : undefined;
    // The release before this one stays beside it (its images are kept by a prune); Caddy's file exists before Docker could make a directory of it.
    // Everything is rendered first (renderCompose can refuse), then written: a refused render leaves the files of the running release alone.
    // A module's own containers: runsc where the host has it. Their data folders exist (world-writable: the image's user is the module's
    // own, whoever that is, and the folder is bind-mounted into that one container) before compose could make them root's.
    const runsc = modules.length ? (seen ?? (await hasRunsc())) : false;
    const placed = placeModuleServices(modules, { paths, runsc, log: null });
    if (placed.resolv) {
      mkdirSync(dirname(placedResolv(paths)), { recursive: true });
      chmodSync(dirname(placedResolv(paths)), 0o700);
      writeWhole(placedResolv(paths), PLACED_RESOLV);
    }
    for (const dir of placed.dirs) {
      mkdirSync(dir, { recursive: true });
      // Only root reaches it through the host: the folders above it are root's alone, and the folder is the image user's.
      for (let d = dirname(dir), i = 0; i < 2; d = dirname(d), i++) chmodSync(d, 0o700);
      chmodSync(dir, 0o777);
    }
    // The module door exists as the kernel last said (a settings push in flight is already the state's).
    const door = (await o.state()).moduleDoor ?? false;
    // The modules' own web services Caddy fronts. On a tailnet each port is Caddy's alone: a `tailscale serve` rule left on it is removed,
    // or (anything but legacy's Grafana proxy) leaves that site unbound rather than failing the release.
    const web: TrustedWeb[] = [];
    for (const t of trustedOf(enabled).filter((t) => isModuleServices(release.foreign[t.module]))) {
      // The front door (app_front) binds a tailnet address and port of its own; that socket is not Caddy's to take.
      // (A public Caddy publishes the port on every address, the tailnet's included.)
      if (front?.port === t.port && (exposure.mode === "public" || (exposure.mode === "tailscale" && front.address === exposure.ip))) {
        await o.disabled?.(t.module, "web", `its address ${t.port} is the app front door's (app_front); change one of them`);
        continue;
      }
      if (exposure.mode === "tailscale" && !(await freeTailscalePort(run, t.port))) {
        await o.disabled?.(t.module, "web", `its address ${t.port} is held by another tailscale serve rule; remove it (tailscale serve --https=${t.port} off) and apply again`);
        continue;
      }
      web.push(t);
    }
    published = web;
    const caddy = renderCaddy(exposure, door, web);
    const frontCaddy = front ? renderFrontCaddy(front) : undefined;
    const digest = (t: string) => createHash("sha256").update(t).digest("hex");
    const dataBytes = dataFsBytes();
    const compose_ = renderCompose(release, exposure, { launcher, moduleDoor: door, caddyfile: digest(caddy), ...(frontCaddy ? { frontCaddyfile: digest(frontCaddy) } : {}), foreignEnabled: enabled, foreignEnv: env, web, moduleServices: modules, runsc, memoryBytes: totalmem(), appsKey: existsSync(join(paths.secrets, "identity", "apps.pem")), ...(dataBytes ? { dataBytes } : {}), ...(workspace ? { workspace } : {}), ...(front ? { front } : {}) }, paths);
    const current = join(paths.opt, "manifest.json");
    // Only a release becomes the rollback's manifest: an unreadable file is replaced, never carried.
    const was = existsSync(current) ? readFileSync(current, "utf8") : null;
    const prior = (() => {
      try {
        const r: unknown = was === null ? null : JSON.parse(was).release;
        return typeof r === "string" ? r : null;
      } catch {
        return null;
      }
    })();
    if (was !== null && prior !== null && prior !== release.release) writeWhole(join(paths.opt, "manifest.prev.json"), was);
    writeWhole(join(paths.opt, "Caddyfile"), caddy);
    if (frontCaddy) writeWhole(join(paths.opt, "Caddyfile.front"), frontCaddy);
    writeWhole(composeFile, compose_);
    writeWhole(current, `${JSON.stringify(release)}\n`);
    for (const d of placed.disabled) await o.disabled?.(d.module, d.service, d.reason);
  }

  // The kernel stops first and alone, and every other service only once it has exited: its in-flight steps (up to DRAIN_MS) may
  // still be using the launcher or the gate. The running kernel gets this release's AppArmor profile first: a profile from before
  // a rule it needs (`signal (receive) peer=runc`) turns Docker's SIGTERM into a denied signal and a SIGKILL 20 s later, so the
  // drain never runs.
  // Each returns every container's stop time, read from Docker right after the stop (its event log rolls over before anyone looks).
  async function stopInOrder(names: string[]): Promise<Stopped[]> {
    await loadApparmor();
    const times: Stopped[] = [];
    const stop = async (group: string[], what: string) => {
      const ids = (await run([...compose, "ps", "-q", ...group], { timeoutMs: PROBE_MS })).out.split("\n").map((l) => l.trim()).filter(Boolean);
      const at = now();
      await ok([...compose, "stop", ...group], what);
      times.push(...(await stopTimes(ids, at)));
    };
    if (names.includes("kernel")) await stop(["kernel"], "stopping the kernel");
    const rest = names.filter((n) => n !== "kernel");
    if (rest.length) await stop(rest, "stopping the services");
    return times;
  }

  // Seconds from `at` to each container's exit, to the tenth, with its exit code; a container Docker cannot read is left out.
  async function stopTimes(ids: string[], at: number): Promise<Stopped[]> {
    if (!ids.length) return [];
    const r = await run(["docker", "inspect", "--format", "{{.Name}} {{.State.FinishedAt}} {{.State.ExitCode}}", ...ids], { timeoutMs: PROBE_MS });
    return r.out
      .split("\n")
      .map((l) => l.trim().split(" "))
      .flatMap(([name = "", end = "", code = ""]) => {
        const t = Date.parse(end);
        return name && !Number.isNaN(t) && t >= at ? [{ name: name.replace(/^\//, ""), s: Math.round((t - at) / 100) / 10, code: Number(code) }] : [];
      });
  }

  // Every service of the release but Postgres, stopped. `front`: the release's front services stay up too (below).
  async function stopCompose(o: { front?: boolean } = {}): Promise<Stopped[]> {
    return stopInOrder((await ok([...compose, "config", "--services"], "listing the services")).out.split("\n").map((l) => l.trim()).filter((n) => n && n !== pgService && !(o.front && FRONT_SERVICES.has(n))));
  }

  // And the launcher's boxes, for a restore. The app boxes among them are returned: a restore starts exactly those again once the
  // database is back (sessions, jobs and runners stay stopped).
  // `apps`: only the app boxes among the launcher's (an update's quiesce: checks, builds and sessions reach the database only through
  // the kernel, which is stopped, so they keep running and their results stand).
  async function runningAppBoxes() {
    const apps = await ok(["docker", "ps", "--no-trunc", "--filter", "label=aidenhq.kind=app", "--format", '{{.ID}}|{{.Label "aidenhq.order"}}|{{.Label "aidenhq.sandbox"}}'], "listing the running app boxes");
    return apps.out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [id = "", order = "", sandbox = ""] = l.split("|");
        return { id, order: Number(order || Number.POSITIVE_INFINITY), name: sandbox.startsWith("app-") ? sandbox.slice(4) : "" };
      })
      .filter((a) => a.id);
  }

  // `front`: Caddy and the front door keep running (an update's quiesce): they hold no database login, and a browser
  // then gets Caddy's reconnecting page instead of a refused connection.
  async function stopServices(o: { apps?: boolean; front?: boolean } = {}): Promise<string[]> {
    return (await stopTimed(o)).apps;
  }
  async function stopTimed(o: { apps?: boolean; front?: boolean }): Promise<{ apps: string[]; times: Stopped[] }> {
    const times = await stopCompose(o.front ? { front: true } : {});
    // The launcher's boxes outlive it (Docker's live restore keeps them): an app or a session may hold a database writer or a
    // login the restore replaces, so every one of them stops with the services. The apps come back afterwards; the rest do not.
    // They come back in the launcher's own start order (`aidenhq.order`, an older box has none): a service whose restart policy is
    // `no` can depend on an earlier one and exit for good when it is started first.
    const boxes = await runningAppBoxes();
    const running = boxes
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((a) => a.id);
    const ids = o.apps ? running : (await ok(["docker", "ps", "-q", "--filter", "label=aidenhq.sandbox"], "listing the launcher's containers")).out.split("\n").map((l) => l.trim()).filter(Boolean);
    // Saved before the stop: a `docker stop` that fails part way has already stopped some of them, and without a record the
    // retry would not know to start those.
    await rememberApps(running);
    await rememberHeldApps(boxes.map((a) => a.name).filter(Boolean));
    if (ids.length) {
      const at = now();
      await ok(["docker", "stop", ...ids], "stopping the launcher's computers and apps");
      times.push(...(await stopTimes(ids, at)));
    }
    return { apps: running, times };
  }

  // The app boxes `stopServices` stopped (already in their start order), started again after the restore as the same containers:
  // `docker stop` is an explicit stop that `restart: unless-stopped` never undoes, and a redeploy is not needed to get an app
  // back. Each one that does not start is returned with docker's reason, so the restore reports it instead of leaving it down.
  async function startAppBoxes(ids: string[]): Promise<{ failed: string[]; ids: string[] }> {
    const failed: string[] = [];
    const failedIds: string[] = [];
    for (const id of ids) {
      const r = await run(["docker", "start", id]);
      if (r.code !== 0) {
        failed.push(`${id}${r.err.trim() ? ` (${r.err.trim().slice(0, 300)})` : ` (exit ${r.code})`}`);
        failedIds.push(id);
      }
    }
    return { failed, ids: failedIds };
  }
  async function startApps(ids: string[]): Promise<string[]> {
    return (await startAppBoxes(ids)).failed;
  }

  // The app boxes a restore has stopped and not started yet, one id a line. They are down, so `docker ps` no longer names
  // them: without this record a failed or crashed restore would never know which apps to bring back.
  const pendingFile = join(paths.data, "restore-apps.pending");
  // A package step this updater deferred because sandbox work was live: due from `at` on, and cleared once a pass converged the pins.
  const packagesFile = join(paths.data, "updater", "packages.pending");
  const packagesPending = (): boolean => {
    if (!existsSync(packagesFile)) return false;
    try {
      const at = Date.parse(z.object({ at: z.string() }).parse(JSON.parse(readFileSync(packagesFile, "utf8"))).at);
      return Number.isNaN(at) || now() >= at;
    } catch {
      return true;
    }
  };
  const deferPackages = (at = now()): void => writeWhole(packagesFile, `${JSON.stringify({ at: new Date(at).toISOString() })}\n`, { mode: 0o600 });
  // The apps an update is holding down, for the kernel's health tick: `<data>/kernel` is the kernel's own data folder.
  const heldFile = join(paths.data, "kernel", HELD_APPS_FILE);
  function pendingApps(): string[] {
    return existsSync(pendingFile) ? readFileSync(pendingFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : [];
  }
  // Add the boxes this attempt stops to any an earlier attempt left pending, before anything stops. One Docker no longer has as
  // an app box (a redeploy or removal since) is dropped, so a stale record never fails a later restore.
  async function rememberApps(ids: string[]): Promise<string[]> {
    const all = [...new Set([...pendingApps(), ...ids])];
    const r = all.length ? await run(["docker", "ps", "-aq", "--no-trunc", "--filter", "label=aidenhq.kind=app"]) : null;
    const live = r && r.code === 0 ? new Set(r.out.split("\n").map((l) => l.trim()).filter(Boolean)) : null;
    const keep = live ? all.filter((id) => live.has(id)) : all;
    if (keep.length) writeWhole(pendingFile, `${keep.join("\n")}\n`);
    else rmSync(pendingFile, { force: true });
    return keep;
  }
  async function forgetApps(): Promise<void> {
    rmSync(pendingFile, { force: true });
    rmSync(heldFile, { force: true });
  }

  // The marker, when it is fresh: an update that died mid-run must not hide a real outage forever.
  function heldMarker(): HeldApps | undefined {
    if (!existsSync(heldFile)) return undefined;
    try {
      const m = HeldApps.safeParse(JSON.parse(readFileSync(heldFile, "utf8")));
      return m.success && Date.now() - m.data.at <= HELD_APPS_MAX_AGE_MS ? m.data : undefined;
    } catch {
      return undefined;
    }
  }
  // Added to any an earlier attempt still holds, before anything stops: dropping them here would let the new kernel judge apps
  // that are still down. A box about to stop again is no longer one this update started: it is down, not starting up.
  function rememberHeldApps(names: string[]): void {
    const m = heldMarker();
    const started = m?.started?.apps.filter((n) => !names.includes(n)) ?? [];
    setHeldApps([...(m?.apps ?? []), ...names], started.length && m?.started ? { at: m.started.at, apps: started } : undefined);
  }
  function setHeldApps(names: string[], started?: { at: number; apps: string[] }): void {
    const all = [...new Set(names)];
    if (all.length || started?.apps.length) writeHeldApps(all, started);
    else rmSync(heldFile, { force: true });
  }
  // The kernel's own user owns this folder.
  const writeHeldApps = (apps: string[], started?: { at: number; apps: string[] }) => writeWhole(heldFile, `${JSON.stringify({ at: Date.now(), apps, ...(started ? { started } : {}) })}\n`, { exclusive: true });
  // Every app box's name by its id, read before any of them starts: a redeploy can remove a stopped box mid-start, and one
  // that no longer exists cannot be inspected afterwards. Undefined when Docker could not say (the marker then stays as it was).
  async function appNamesById(): Promise<Map<string, string> | undefined> {
    const r = await run(["docker", "ps", "-a", "--no-trunc", "--filter", "label=aidenhq.kind=app", "--format", '{{.ID}}|{{.Label "aidenhq.order"}}|{{.Label "aidenhq.sandbox"}}']);
    if (r.code !== 0) return undefined;
    const names = new Map<string, string>();
    for (const line of r.out.split("\n")) {
      const [id = "", , sandbox = ""] = line.trim().split("|");
      if (id && sandbox.startsWith("app-")) names.set(id, sandbox.slice(4));
    }
    return names;
  }

  // The app boxes to start once a restore ends. When the database was restored they start now, saved and new together, and
  // the record goes once every one of them did. When it was not, a half-applied restore may be in the database: its writers
  // stay stopped, and the record carries them to the retry. Returns the ids that did not start.
  async function restoreApps(ids: string[], dbRestored: boolean): Promise<string[]> {
    const all = await rememberApps(ids);
    if (!dbRestored) return [];
    // The names before the starts: a redeploy can remove a stopped box between the record and this pass, so its start and a
    // later inspect both fail. Knowing them now still lets the marker name only the boxes that really failed.
    const names = await appNamesById();
    const started = await startAppBoxes(all);
    if (!started.failed.length) {
      rmSync(pendingFile, { force: true });
      // The boxes come back, but stay held through their own startup grace: a health path slower to open than the old
      // deploy's grace must not be judged as an outage on the next tick.
      const back = all.map((id) => names?.get(id)).filter((n): n is string => n !== undefined);
      if (back.length) setHeldApps([], { at: Date.now(), apps: back });
      else rmSync(heldFile, { force: true });
      return [];
    }
    if (names === undefined) return started.failed;
    const failed = new Set(started.ids);
    // Only the boxes that did not start stay held until the marker ages out: the others are running again and are held only
    // through their startup grace.
    const back = all.filter((id) => !failed.has(id)).map((id) => names.get(id)).filter((n): n is string => n !== undefined);
    const down = started.ids.map((id) => names.get(id)).filter((n): n is string => n !== undefined);
    setHeldApps(down, back.length ? { at: Date.now(), apps: back } : undefined);
    return started.failed;
  }

  // A restore by hand: every service but Postgres stopped (none keeps a container file open while the files are replaced) and the
  // app boxes remembered before anything stops, so a stop that fails part way or a crash leaves them for the next attempt. Then
  // `fn`, which calls `restored()` once the database is whole again, then the boxes started again (sessions, jobs and runners stay
  // stopped). Returns the ones that did not start.
  async function withAppsStopped(fn: (restored: () => void) => Promise<void>): Promise<string[]> {
    const appIds = await stopServices();
    let dbRestored = false;
    try {
      await fn(() => void (dbRestored = true));
    } catch (e) {
      // A failed database restore may have half applied the dump: starting an app then lets it write into what the retry drops. Its
      // boxes stay stopped, and the saved list starts them once a restore succeeds; a later failure still brings them back because
      // the database is already whole. This cleanup never replaces the restore's own error: a failure here is reported beside it.
      try {
        const notStarted = await restoreApps(appIds, dbRestored);
        if (dbRestored && notStarted.length) console.error(`updater: the restore failed and these app boxes did not start: ${notStarted.join("; ")}`);
        else if (!dbRestored) console.error(`updater: the database was not restored, so the app boxes stay stopped until a restore succeeds: ${appIds.join("; ")}`);
      } catch (cleanup) {
        console.error(`updater: the restore failed and its app boxes could not be recorded or started: ${errText(cleanup)}`);
      }
      throw e;
    }
    return restoreApps(appIds, true);
  }

  // Whether the database has the vault's table (made by the release that keeps secrets there).
  async function vaultTable(): Promise<boolean> {
    const r = await inPg(`psql -U ${USER} -d ${DB} -tAc "select to_regclass('core.secrets') is not null"`, "reading whether the vault table exists");
    return r.out.trim() === "t";
  }

  // Whether docker has the gVisor runtime registered (the installer's daemon.json does it when runsc is installed).
  // A daemon that does not answer is not a host without runsc: that would drop every third-party service from the next render.
  const hasRunsc = async () => {
    const r = await ok(["docker", "info", "-f", "{{json .Runtimes}}"], "reading docker's runtimes", { timeoutMs: 15_000 });
    return /"runsc"\s*:/.test(r.out);
  };
  // Whether the last render of these services saw runsc (undefined: none yet, or no services).
  let renderedRunsc: boolean | undefined;

  /**
   * The kernel joins each placed module network after `up`, never through compose: a network added to the kernel's own entry would
   * recreate the kernel container in the middle of the push that carries it, as an official module avoids by declaring its network
   * from the release. Idempotent (already joined is fine) and run after every `up` and by the health loop, since a recreated kernel
   * starts without them.
   */
  async function joinModuleNetworks() {
    const s = await o.state();
    const modules = s.moduleServices ?? [];
    const placed = modules.length ? placeModuleServices(modules, { paths, runsc: await hasRunsc(), log: null }) : undefined;
    const want = placed?.networks ?? [];
    const id = (await run([...compose, "ps", "-q", "kernel"])).out.trim().split("\n")[0];
    for (const net of want) {
      if (!id) break;
      // A low gateway priority: without it docker takes the kernel's default route from the lexically first network, which is this one
      // (`aidenhq-mod-…` sorts before `aidenhq_internal`), moving all the kernel's outbound traffic onto a module's bridge.
      const r = await run(["docker", "network", "connect", "--gw-priority", "-1", net, id]);
      if (r.code !== 0 && !/already exists|already connected/i.test(r.err)) throw failure(`joining the kernel to ${net}`, r);
    }
    // A retired module's network (compose removes its containers as orphans, never the network): the kernel leaves it and it goes, but
    // only an updater-owned one of this project, and one still in use stays (the removal then fails, which is no matter).
    const owned = await run(["docker", "network", "ls", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "name=aidenhq-mod-", "--format", "{{.Name}}"]);
    if (owned.code !== 0) return;
    for (const net of owned.out.split("\n").map((l) => l.trim()).filter((n) => n.startsWith("aidenhq-mod-") && !want.includes(n))) {
      if (id) await run(["docker", "network", "disconnect", net, id]);
      await run(["docker", "network", "rm", net]);
    }
  }

  /**
   * Services placed without runsc are placed again once the host has it (or when nothing is known of the last placement, as after
   * the updater started): the file rendered again and only the module services started, never the rest of the project. The
   * placement counts as made only once `up` succeeded, so a failed one is tried again at the next call.
   */
  async function reconcilePlacement(): Promise<void> {
    const s = await o.state();
    const modules = s.moduleServices ?? [];
    if (!modules.length) return;
    const runsc = await hasRunsc();
    if (renderedRunsc !== undefined && renderedRunsc === runsc) return;
    const running = CoreManifest.parse(JSON.parse(readFileSync(join(paths.opt, "manifest.json"), "utf8")));
    renderedRunsc = undefined;
    // One reading of the runtimes renders the file and picks what starts and what goes; it counts as made only once all of it is done.
    await render(running, s.exposure, s.foreignEnabled ?? [], s.launcher, s.front, s.foreignEnv ?? {}, modules, runsc);
    const placed = placeModuleServices(modules, { paths, runsc, log: null });
    // A third-party service the host can no longer sandbox is removed first, whatever else fails: by the project's and service's labels,
    // since compose no longer knows a service the file omits (never the rest of the project).
    for (const d of placed.disabled) {
      const name = serviceName(d.module, d.service);
      const ids = (await ok(["docker", "ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`, "--filter", `label=com.docker.compose.service=${name}`], `finding ${d.module}/${d.service}`)).out.split("\n").map((l) => l.trim()).filter(Boolean);
      if (ids.length) await ok(["docker", "rm", "-f", ...ids], `removing ${d.module}/${d.service}, which this host cannot sandbox`);
    }
    const names = Object.keys(placed.services);
    if (names.length) await ok([...compose, "up", "-d", ...names], "placing the module services");
    renderedRunsc = runsc;
  }

  // The install's one workspace row, read inside the postgres container.
  // A module volume whose image's user does not own its mount point: made under the name and labels compose gives it, and its root
  // (only, never what is inside) handed to that user by the release's own Postgres image with no network whenever it is not that
  // user's, so a hand-over cut short is finished at the next render.
  async function ownVolume(release: CoreManifest, v: { volume: string; owner: string }) {
    const name = `${PROJECT}_${v.volume}`;
    const image = release.images.postgres;
    if (!image) throw new Error(`${release.release} pins no postgres image`);
    const have = await run(["docker", "volume", "inspect", name]);
    if (have.code !== 0 && !/no such volume/i.test(have.err)) throw new Error(`reading ${name} failed (exit ${have.code}): ${have.err.trim().slice(0, 200)}`);
    if (have.code !== 0) await ok(["docker", "volume", "create", "--label", `com.docker.compose.project=${PROJECT}`, "--label", `com.docker.compose.volume=${v.volume}`, name], `making ${name}`);
    const docker = ["docker", "run", "--rm", "--network", "none", "--user", "0:0", "-v", `${name}:/v`];
    const owner = (await ok([...docker, "--entrypoint", "stat", image, "-c", "%u:%g", "/v"], `reading ${name}'s owner`)).out.trim();
    if (owner !== v.owner) await ok([...docker, "--entrypoint", "chown", image, v.owner, "/v"], `handing ${name} to ${v.owner}`);
  }

  async function workspaceId(): Promise<string | undefined> {
    const r = await inPg(`psql -U ${USER} -d ${DB} -tAc "select id from core.workspaces order by created_at limit 1"`, "reading the workspace id");
    return r.out.trim() || undefined;
  }

  // Each probe gets what is left of the deadline (at least a second) as its own bound: a hung `docker compose exec` is killed
  // rather than holding the wait past it.
  const poll = (what: string, timeoutMs: number, probe: (leftMs: number) => Promise<boolean>, every = POLL_MS) => until(what, timeoutMs, probe, { every, now, sleep });

  const host: Omit<DockerHost, "server"> = {
    published: () => published ?? publishedOnDisk(),
    installProfiles: loadProfiles,
    networkUp,
    // The compose file and Caddyfile for `release`, written without starting anything (a cutover names each service it starts);
    // `provision: false` before its database is migrated.
    async render(release: CoreManifest, x: { provision?: boolean } = {}) {
      const s = await o.state();
      await render(release, s.exposure, s.foreignEnabled ?? [], s.launcher, s.front, s.foreignEnv ?? {}, s.moduleServices ?? [], undefined, x.provision !== false);
    },

    // runsc's `--overlay2=none` (and its path) merged into daemon.json; a changed file is reloaded without stopping a container
    // (SIGHUP carries `runtimes`). Returns whether it changed.
    async applyDaemonConfig(runscPath) {
      const file = o.daemonFile ?? "/etc/docker/daemon.json";
      const before = existsSync(file) ? readFileSync(file, "utf8") : "";
      // And an old 5 GB cap this installer wrote becomes the ceiling, on every update (a host installed before the ceiling).
      const after = replaceOldCap(mergeDaemon(before, runscPath), buildCacheCeilingGb(diskBytesAt(dataRootOf(before))));
      if (after === before) return false;
      // The file keeps its own mode (it may hold a proxy credential); a new one is 0600.
      writeWhole(file, after, { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o600 });
      try {
        await ok(["systemctl", "reload", "docker"], "reloading docker for daemon.json");
      } catch (e) {
        // Put the old file back, so the next call sees the difference and reloads again.
        if (before) writeWhole(file, before, { mode: statSync(file).mode & 0o777 });
        else rmSync(file, { force: true });
        throw e;
      }
      return true;
    },
    verifyRoute: o.verifyRoute,
    selfReplace: o.selfReplace,
    // A package install restarts Docker. With an operator's own live-restore=false, app boxes with restart policy `no` stay down
    // and the later quiesce no longer sees them; start the ones this step stopped, in their start order. The restart also stops
    // checks, builds and sessions, which a normal update deliberately leaves running: with work in flight it is deferred to a
    // later idle pass instead (the marker `packagesPending` reads), so no in-flight work is lost.
    async packages() {
      if ((await o.busy(PACKAGES_BUSY_MS).catch(() => undefined)) !== 0) {
        deferPackages();
        console.error("updater: host package convergence waits until no sandbox work is running");
        return;
      }
      const before = (await runningAppBoxes()).sort((a, b) => a.order - b.order).map((a) => a.id);
      // The app boxes this step stopped that are still down: started again as the same containers, each failure with Docker's
      // reason and its id recorded so a later restore start brings it back.
      const restore = async (): Promise<string[]> => {
        const running = new Set((await runningAppBoxes().catch(() => [])).map((a) => a.id));
        const missing = before.filter((id) => !running.has(id));
        const started = await startAppBoxes(missing).catch((err: unknown) => ({ failed: [`they could not be started: ${errText(err)}`], ids: missing }));
        if (started.failed.length) await rememberApps(started.ids).catch(() => undefined);
        return started.failed;
      };
      try {
        await o.packages();
      } catch (e) {
        // The pins are still undone: a later idle pass retries the package run itself.
        deferPackages(now() + PACKAGES_RETRY_MS);
        const failed = await restore();
        if (failed.length) throw new Error(`${errText(e)}; then ${failed.length} app box${failed.length === 1 ? "" : "es"} did not start: ${failed.join("; ")}`);
        throw e;
      }
      // The packages converged: a deferred marker is done even if an app box below cannot be brought back.
      rmSync(packagesFile, { force: true });
      const failed = await restore();
      if (failed.length) throw new Error(`the package step left ${failed.length} app box${failed.length === 1 ? "" : "es"} stopped: ${failed.join("; ")}`);
    },
    packagesPending,
    drain: o.drain,
    busy: o.busy,

    async selfDigest() {
      return `sha256:${createHash("sha256").update(readFileSync(process.execPath)).digest("hex")}`;
    },

    // One image at a time, each attempt a whole pull: containerd keeps the layers it already has, so a retry resumes rather
    // than restarts. The last attempt's stderr is what the refusal carries, so a reset is named as the reason.
    async pull(images) {
      for (const image of images) {
        // A digest names its content: one the host already holds needs no registry, so a registry outage cannot stop an update.
        if (image.includes("@sha256:") && (await run(["docker", "image", "inspect", "--format", "{{.Id}}", image])).code === 0) {
          console.error(`updater: have ${image}`);
          continue;
        }
        let failed: CommandFailed | undefined;
        for (let attempt = 1; attempt <= PULL_ATTEMPTS; attempt++) {
          const r = await run(["docker", "pull", "--quiet", image]);
          if (r.code === 0) { failed = undefined; break; }
          failed = failure(`pulling ${image}`, r);
          if (attempt < PULL_ATTEMPTS) {
            console.error(`updater: pulling ${image} failed (attempt ${attempt}/${PULL_ATTEMPTS}, exit ${r.code}): ${reason(r, 200)}; retrying`);
            await backoff(attempt);
          }
        }
        if (failed) throw failed;
        console.error(`updater: pulled ${image}`);
      }
    },

    // Every database writer down before a dump a rollback may restore: the services but Postgres, and the app boxes (they hold their
    // own database roles; recorded first, in `restore-apps.pending`, so a kill leaves the record). `all`: every launcher box too, as
    // the manual restore does, before the database is dropped and restored under them. Already stopped is fine: a replay does it again.
    async quiesce(o = {}) {
      return (await stopTimed({ apps: !o.all, front: !o.all })).times;
    },

    // The apps the record holds, started again once the release (or the restored one) answers /ready. Nothing recorded: nothing to do.
    async resumeApps() {
      const ids = pendingApps();
      resumed = ids;
      return ids.length ? restoreApps(ids, true) : [];
    },

    async dbReady(timeoutMs) {
      return poll("postgres to accept connections", timeoutMs, async (left) => (await run([...compose, "exec", "-T", pgService, "pg_isready", "-h", "127.0.0.1"], { timeoutMs: left })).code === 0).then(
        () => true,
        () => false,
      );
    },

    // A restore an earlier (killed) attempt started may still run: its `pg_restore` in the tool container is removed, and its
    // `dropdb` inside the Postgres container ends, before another starts.
    async restoreEnded() {
      await stopPgTool();
      await poll("an earlier restore to end", 30 * 60_000, async (left) => (await run([...compose, "exec", "-T", pgService, "sh", "-c", "grep -sqxE 'pg_restore|dropdb' /proc/[0-9]*/comm; [ $? -ne 0 ]"], { timeoutMs: left })).code === 0);
    },

    // What can run while the new kernel is held (some module services start only once it opens, so they are not asked here): the
    // launcher and every reserved service this release rendered are running, and the board's loopback site (Caddy, 127.0.0.1:3121, in
    // every mode) answers with this release's held identity, so the route reaches the candidate before anything opens. A force run's
    // kernel opened from its existing row: its ready identity counts.
    async heldChecks(release, force) {
      const rendered = new Set(await services());
      const ps = await ok([...compose, "ps", "--all", "--format", "json"], "listing the release's containers");
      const want = [...RESERVED].filter((n) => n !== "kernel" && rendered.has(n));
      const down = composeServices(ps.out, want).filter((x) => want.includes(x.name) && !x.running).map((x) => x.name);
      if (down.length) throw new Error(`${down.join(", ")} ${down.length === 1 ? "is" : "are"} not running while ${release} is held`);
      let last = "no answer";
      await poll(`the board's loopback route to reach ${release}`, 60_000, async () => {
        const r = await board();
        last = `${r.status} ${r.body.slice(0, 120)}`;
        const s = r.state;
        return (s.state === "held" && s.prepared === release) || (force && s.state === "ready" && s.release === release);
      }).catch(() => {
        throw new Error(`the board's loopback route did not reach the held ${release} (last answer: ${last})`);
      });
    },

    async stop() {
      const have = new Set(await services());
      return stopInOrder(["kernel", "launcher"].filter((s) => have.has(s)));
    },

    // The dump, as a new generation (dumps.ts): `pg_dump -Fd -j`, compressed per table with zstd level 1, decoded in full, with its
    // roles and record, all fsynced; only then does the pointer name it, and the one it replaced goes. A failure, or a kill at any
    // point, leaves the pointer on the good one; a generation a killed updater left behind is removed at the next dump.
    async dump(of, x = {}) {
      const into = x.into ?? paths.dumps;
      await stopPgTool();
      sweep(into);
      const g = newGeneration(into);
      const gen = dirname(g.dump);
      try {
        // The roles the database names beside the dump (a database dump carries none, and its grants name the module and source
        // logins): its owners and grantees (`pg_shdepend`, the database's own CONNECT and TEMP grantees included), the roles those are
        // members of, a role that is a member of one of them and that no database names (a login linked only by membership), the
        // grantors of the memberships kept, and the roles with settings in this database, each to the end of the chain. A superuser
        // is not followed: it needs no membership, and it may hold another database's roles (a cutover grants its app to the owner).
        // Another database's roles on a shared cluster stay out: a restore never rewrites them. The set is read on both sides of
        // `pg_dump`: one created or dropped while it ran would leave a roles file the dump's grants do not match, and `restore-dump`
        // applies the roles before it drops the database. A set that moved re-dumps rather than record a pair that cannot be
        // restored together.
        const named = ROLES_SQL;
        const dependsOn = async () => (await inPg(`psql -v ON_ERROR_STOP=1 -U ${USER} -d ${DB} -tAc '${named}'`, "reading the roles the database names")).out;
        let roles = "";
        let keep = "";
        let sha256 = "";
        for (let attempt = 1; ; attempt++) {
          const before = await dependsOn();
          rmSync(g.dump, { recursive: true, force: true });
          await pgTool([`${gen}:/gen`], 'pg_dump -Fd -j "$1" -Z zstd:1 -C -f /gen/db "$PGDATABASE"', "pg_dump", [String(JOBS)]);
          if (!existsSync(join(g.dump, "toc.dat")) || statSync(join(g.dump, "toc.dat")).size === 0) throw new Error("pg_dump wrote nothing");
          // One full decode, split across the jobs: every entry of the table of contents goes to one `pg_restore`, which reads and
          // decompresses its data, so a cut-short or corrupt file fails here. The digest is read meanwhile.
          [, sha256] = await Promise.all([pgTool([`${g.dump}:/db:ro`], DECODE_SH, "decoding the dump with pg_restore", [String(JOBS)]), dumpDigest(g.dump)]);
          // Without role comments and security labels (AidenHQ sets none): a multi-line one cannot be filtered line by line.
          const after = (await inPg(`pg_dumpall -U ${USER} --roles-only --no-comments --no-security-labels`, "reading the cluster's roles")).out;
          if (before === (await dependsOn())) { roles = after; keep = before; break; }
          if (attempt >= 3) throw new Error("the roles the database names changed while it was dumped: it is dumped again once they settle");
        }
        // As SQL a new server applies over its own: those roles only, the superuser left out, each role made only where it is missing.
        writeWhole(g.roles, restorableRoles(roles, new Set(z.array(z.string()).parse(JSON.parse(keep)))), { mode: 0o600 });
        // The record binds the dump, its roles and the master key, so every reader checks them before it drops anything.
        const meta = (await o.recordOf?.(of)) ?? { from: of ?? null };
        writeWhole(g.record, `${JSON.stringify({ from: meta.from, sha256, roles: await sha256File(g.roles), key: meta.key })}\n`, { mode: 0o600 });
        await x.add?.(gen, sha256);
        publish(into, g);
      } catch (e) {
        await stopPgTool();
        if (generationIn(into)?.name !== g.name) rmSync(gen, { recursive: true, force: true });
        throw e;
      }
    },

    stopServices,
    startApps,
    pendingApps,
    rememberApps,
    forgetApps,
    restoreApps,
    withAppsStopped,

    // A dump from another server: its roles first (the database's grants name them), then the database as `restoreDump` restores one.
    async restoreRoles() {
      const roles = generationIn(paths.dumps)?.roles;
      if (!roles || !existsSync(roles)) throw new Error(`there is no roles file in ${paths.dumps}: a dump made before roles were kept cannot be restored on a new server`);
      await inPg(`psql -v ON_ERROR_STOP=1 -q -U ${USER} -d postgres`, "restoring the roles", { stdinFile: roles });
    },

    async moduleMigrationsChanged(from, to) {
      const of = async (m: CoreManifest) => {
        const r = await run(["docker", "run", "--rm", "--network", "none", m.images.aidenhq ?? "", "schema", "--modules"], { timeoutMs: 120_000 });
        return r.code === 0 ? r.out.trim() : null;
      };
      const [a, b] = [await of(from), await of(to)];
      return a === null || b === null || a !== b;
    },

    secretsUnmoved() {
      // Only a record that says so is a finished move: none (never tried: the updater's start or the installer tries it) and one
      // that cannot be read hold the update too.
      let r: ReturnType<typeof SecretsCutoverState.safeParse>;
      try {
        r = SecretsCutoverState.safeParse(JSON.parse(readFileSync(secretsCutoverFile(paths), "utf8")));
      } catch (e) {
        return e instanceof Error && "code" in e && e.code === "ENOENT" ? "it has not been tried yet" : "its record cannot be read";
      }
      if (!r.success) return "its record cannot be read";
      return r.data.state === "complete" || r.data.state === "none" ? null : r.data.state === "running" ? "it stopped part-way" : r.data.detail;
    },

    async tidySecrets(backup) {
      const write = (state: SecretsCutoverState["state"], detail: string) =>
        writeWhole(secretsCutoverFile(paths), `${JSON.stringify({ state, detail: detail.replace(/\s+/g, " ").trim().slice(0, 500), at: Math.floor(now() / 1000) })}\n`);
      const record = (state: SecretsCutoverState["state"], detail: string) => {
        try {
          write(state, detail);
        } catch (e) {
          console.error("updater: recording the secrets cutover failed:", errText(e));
        }
      };
      // The first write must land: a later one that cannot be written then leaves "running", which holds every onward update.
      write("running", "checking for the old encrypted vault");
      const tidySecretsNow = async (): Promise<string | null> => {
      const etc = o.etc ?? "/etc";
      const home = o.home ?? "/root";
      const view = inodePath(paths.secrets);
      const mounted = async () => (await run(["mountpoint", "-q", paths.secrets])).code === 0;
      // `-T` also finds the filesystem containing a path: only an exact mountpoint is the view's holder, never a parent mount.
      const mountedAt = async (): Promise<{ fstype: string; source: string } | null> => {
        const r = await run(["findmnt", "-J", "-o", "TARGET,FSTYPE,SOURCE", "-T", paths.secrets]);
        if (r.code !== 0 || !r.out.trim()) return null;
        let json: unknown;
        try {
          json = JSON.parse(r.out);
        } catch {
          return null;
        }
        const parsed = Findmnt.safeParse(json);
        const fs = parsed.success ? parsed.data.filesystems[0] : undefined;
        return fs && inodePath(fs.target) === view ? { fstype: fs.fstype, source: fs.source } : null;
      };
      // The cipher mounted at the view, when findmnt can tell: that is the live vault, whatever the unit wrote for the view.
      const anyUnit = VAULT_UNITS.some((name) => existsSync(join(etc, "systemd", "system", name)));
      const mountedBefore = anyUnit ? await mounted() : false;
      const exact = mountedBefore ? await mountedAt() : null;
      const source = exact ? inodePath(exact.source) : null;
      // A legacy installer's unit of the same name mounts its own folder: only a unit that serves this view (or the cipher mounted
      // at it) holds it, and its ciphertext is wherever that ExecStart mounts from (an earlier core could use another folder).
      const written: (UnitWords & { name: string; file: string })[] = [];
      for (const name of VAULT_UNITS) {
        const file = join(etc, "systemd", "system", name);
        if (!existsSync(file)) continue;
        try {
          written.push({ name, file, ...(await unitWords({ name, file }, paths.secrets, source, run)) });
        } catch (e) {
          throw new Error(`${name} (${file}) cannot be read: ${errText(e)}`);
        }
      }
      // The core's own unit is ours: when neither its words nor the mount resolve it, reading it went wrong and it says so.
      const core = written.find((u) => u.name === VAULT_UNIT);
      let units = written.filter((u) => u.namesView || u.namesSource);
      // A unit whose file is gone cannot serve the view: reset its failed state only when systemd still retains the failure,
      // whatever its LoadState. A `not-found` name that never existed is not reset. A unit file of its own may serve another view and keeps its state.
      const resetMissing = async (): Promise<string[]> => {
        const names: string[] = [];
        for (const name of VAULT_UNITS) {
          if (existsSync(join(etc, "systemd", "system", name))) continue;
          const load = await run(["systemctl", "show", "-p", "LoadState", "--value", name]);
          const active = await run(["systemctl", "show", "-p", "ActiveState", "--value", name]);
          const loadState = load.out.trim();
          const activeState = active.out.trim();
          if (load.code === 0 && active.code === 0 && (loadState === "loaded" || loadState === "not-found") && activeState === "failed") names.push(name);
        }
        return names;
      };
      const resetFailed = async (names: readonly string[]) => {
        for (const name of names) await run(["systemctl", "reset-failed", name]);
      };
      const holder = async (mount: { fstype: string; source: string } | null): Promise<string> => {
        const f = await run(["fuser", "-m", paths.secrets]);
        const pids = `${f.out} ${f.err}`.split(/\s+/).filter((word) => /^\d+$/.test(word));
        const handles = f.code === 127 ? "fuser is not installed" : pids.length ? `open handles: ${pids.join(", ")}` : "no process holds it";
        if (!mount) return `findmnt could not tell what holds it; ${handles}`;
        const names = units.filter((u) => u.cipher === inodePath(mount.source)).map((u) => u.name);
        return `mounted from ${mount.source} (${mount.fstype})${names.length ? ` by ${names.join(", ")}` : ""}; ${handles}`;
      };
      // Every path out of here reports what it found: null means there is no old vault left, never that one was left unseen.
      const diagnose = async (): Promise<string> => {
        const files = VAULT_UNITS.map((name) => {
          const u = written.find((w) => w.name === name);
          return u ? `${u.file} (present: ExecStart=${u.raw})` : `${join(etc, "systemd", "system", name)} (absent)`;
        });
        const dirs = [join(paths.data, "vault.enc"), join(home, ".local/share/aidenhq/vault.enc")].map((d) =>
          `${d} (${existsSync(join(d, "gocryptfs.conf")) ? "holds gocryptfs.conf" : "no vault"})`,
        );
        const live = await mounted();
        const at = live ? await mountedAt() : null;
        const state = live ? `mounted${at ? ` from ${at.source} (${at.fstype})` : " from an unknown source"}` : "not mounted";
        return [...files, ...dirs, `the view ${paths.secrets} is ${state}`, `core.secrets ${(await vaultTable()) ? "exists" : "does not exist"}`].join("; ");
      };
      if (core && !units.includes(core)) {
        throw new Error(`${VAULT_UNIT} (${core.file}) names neither the view ${paths.secrets} nor the cipher mounted there, so its ExecStart cannot be trusted: ${await diagnose()}`);
      }
      if (!units.length) {
        // A unit for another view keeps its own vault: only a folder no unit names is an old vault left behind without a unit.
        const orphan = [join(paths.data, "vault.enc"), join(home, ".local/share/aidenhq/vault.enc")].filter(
          (d) => existsSync(join(d, "gocryptfs.conf")) && !written.some((u) => u.cipher === inodePath(d)),
        );
        if (orphan.length) throw new Error(`an old vault is still at ${orphan.join(", ")} and no unit serves ${paths.secrets}: ${await diagnose()}`);
        const missing = await resetMissing();
        await resetFailed(missing);
        record(
          "complete",
          missing.length
            ? `no old vault is left; reset the failed state of ${missing.join(", ")} (no unit file)`
            : `no old vault is left: no unit file serves ${paths.secrets} and no ciphertext folder holds one`,
        );
        return null;
      }
      // The release keeps its secrets in the database only once it made the table; before that the vault cannot be taken in.
      if (!(await vaultTable())) throw new Error(`the release has no core.secrets table, so the old vault at ${paths.secrets} cannot be taken in: ${await diagnose()}`);
      record("running", "moving the old vault's secrets into the database");
      const headless = units.find((u) => !u.cipher);
      if (headless) throw new Error(`${headless.name} (${headless.file}) serves ${paths.secrets} but names no cipher before it: ExecStart=${headless.raw}`);
      const candidates = units;
      const backedUp = join(paths.opt, "secrets-moved.dumped");
      // A marker in the current format names the ciphertext folders whose secrets the fresh dump holds: a run resumed after the
      // unmount skips the dump only for those, so it can never delete a vault its dump does not cover. An older marker (empty, or
      // not this JSON) records only that a dump was made, not what it covers: the parser that wrote it may not have recognized
      // every vault (a view spelled with a trailing slash), so it is trusted as neither coverage nor a finished dump.
      const markerText = existsSync(backedUp) ? readFileSync(backedUp, "utf8").trim() : undefined;
      const named = (() => {
        if (!markerText) return null;
        try {
          const listed = z.object({ ciphers: z.array(z.string()) }).safeParse(JSON.parse(markerText));
          return listed.success ? new Set(listed.data.ciphers.map(inodePath)) : null;
        } catch {
          return null;
        }
      })();
      const marker = named ? markerText : undefined;
      const covered = new Set<string>(named ?? []);
      let ciphers = [...new Set(units.map((u) => u.cipher).filter((c): c is string => c !== null).filter((c) => existsSync(join(c, "gocryptfs.conf"))))];
      // One view can only be one vault. With two ciphertext folders, the one findmnt says is mounted at the view is the one to
      // take in and remove; the other unit and folder stay for their own view. A run cut short after the selected vault was
      // unmounted leaves both folders with no mount to pick one: its marker names the vault the dump holds, so resume on that one.
      const servingMounted = source ? units.filter((u) => u.cipher === source) : [];
      if (ciphers.length > 1) {
        const resumed = ciphers.filter((c) => covered.has(c));
        if (source && servingMounted.length) {
          units = servingMounted;
          ciphers = ciphers.filter((c) => c === source);
        } else if (!source && resumed.length === 1) {
          units = units.filter((u) => u.cipher === resumed[0]);
          ciphers = resumed;
        } else {
          const why = !source && resumed.length > 1
            ? `its dump marker names them all (${resumed.join(", ")})`
            : exact ? `${exact.source} (${exact.fstype}) names none of their ciphertext folders` : "the mounted cipher could not be determined";
          throw new Error(`more than one vault serves ${paths.secrets}: ${ciphers.join(", ")}; ${why}; reconcile them before the cutover`);
        }
      } else if (source && !servingMounted.length) {
        throw new Error(`the old vault at ${paths.secrets} is ${await holder(exact)}; no unit here serves that cipher (${units.map((u) => `${u.name} names ${u.cipher}`).join(", ")}); reconcile it before the cutover`);
      }
      const running = CoreManifest.parse(JSON.parse(readFileSync(join(paths.opt, "manifest.json"), "utf8")));
      const s = await o.state();
      const again = () => render(running, s.exposure, s.foreignEnabled ?? [], s.launcher, s.front, s.foreignEnv ?? {}, s.moduleServices ?? []);
      // Which unit was holding the view before the stop: the rollback starts that one again, not the one whose start lost.
      let restore: readonly string[] = servingMounted.length ? servingMounted.map((u) => u.name) : units.some((u) => u.name === VAULT_UNIT) ? [VAULT_UNIT] : [units[0]!.name];
      const unitState = async (names: readonly string[]) => {
        const active = await run(["systemctl", "is-active", ...names]);
        const states = active.out.trim().split("\n");
        return names.map((name, i) => `${name}=${states[i]?.trim() || "unknown"}`).join(", ");
      };
      // gocryptfs refuses a view that is still an old mount: wait for it to clear before starting, and retry the start once.
      const startAgain = async (names: readonly string[]) => {
        await resetFailed(units.map((u) => u.name));
        const start = async () => {
          for (const name of names) await ok(["systemctl", "enable", "--now", name], `starting ${name} again`);
        };
        await poll("the old vault's view to clear", UNMOUNT_WAIT_MS, async () => !(await mounted()), UNMOUNT_POLL_MS);
        try {
          await start();
        } catch {
          await poll("the old vault's view to clear", UNMOUNT_WAIT_MS, async () => !(await mounted()), UNMOUNT_POLL_MS);
          try {
            await start();
          } catch (e) {
            // A start that still cannot mount must not leave the unit failed forever: the reason is in the thrown error.
            await resetFailed(names);
            throw e;
          }
        }
      };
      // A plain folder is what renders write while the old vault unit is down. gocryptfs refuses to mount over one that holds
      // files, so it is moved aside and the vault mounts on an empty view; the database rebuilds the plain folder after the unmount.
      // The fixed name lets a run interrupted after the move find the copy and finish importing it.
      const asidePath = `${paths.secrets}.plain`;
      let aside: string | null = existsSync(asidePath) ? asidePath : null;
      const viewHasFiles = (): boolean => {
        try {
          return statSync(paths.secrets).isDirectory() && readdirSync(paths.secrets).length > 0;
        } catch {
          return false;
        }
      };
      const setAside = async (): Promise<void> => {
        if (await mounted()) return;
        if (aside) {
          if (viewHasFiles()) throw new Error(`both ${paths.secrets} and the moved plain folder ${aside} hold files: reconcile them before the cutover`);
          return;
        }
        if (!viewHasFiles()) return;
        const was = statSync(paths.secrets);
        renameSync(paths.secrets, asidePath);
        // gocryptfs runs as the vault's user: the empty mountpoint must keep the folder's owner and mode.
        mkdirSync(paths.secrets, { recursive: true, mode: was.mode & 0o777 });
        chmodSync(paths.secrets, was.mode & 0o777);
        if (process.getuid?.() === 0) chownSync(paths.secrets, was.uid, was.gid);
        aside = asidePath;
      };
      const discardAside = (): void => {
        if (!aside) return;
        rmSync(aside, { recursive: true, force: true });
        aside = null;
      };
      // Files in the plain folder that have no row (an installer's own) are taken in when a vault opens: copy them into the mounted
      // view before provision opens it, and let the live plain copy win where the old vault holds an older file of the same name.
      const keepAsideFiles = (): void => {
        if (!aside) return;
        const from = aside;
        const own = (path: string) => {
          if (process.getuid?.() === 0) chownSync(path, UID, UID);
        };
        const folder = (rel: string): string => {
          let at = paths.secrets;
          for (const part of rel.split("/").filter(Boolean)) {
            at = join(at, part);
            const found = lstatSync(at, { throwIfNoEntry: false });
            if (found) {
              // A plain secret below a path the old vault holds as a file (or a link) has nowhere to go on the mounted view:
              // refuse the cutover rather than skip the secret and lose it with the moved folder.
              if (!found.isDirectory()) throw new Error(`${at} is not a directory: reconcile the plain secrets folder and the old vault before the cutover`);
            } else {
              mkdirSync(at, { mode: 0o700 });
              own(at);
            }
          }
          return at;
        };
        const walk = (rel: string): void => {
          for (const entry of readdirSync(join(from, rel), { withFileTypes: true })) {
            const name = rel ? `${rel}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
              walk(name);
              continue;
            }
            if (!entry.isFile()) continue;
            const parent = folder(rel);
            const to = join(parent, entry.name);
            const found = lstatSync(to, { throwIfNoEntry: false });
            if (found && !found.isFile()) throw new Error(`${to} is not a regular file: reconcile it before the cutover`);
            // The live release serves the plain folder; a same-named file there is newer than the old vault's copy.
            copyFileSync(join(from, name), to);
            chmodSync(to, 0o600);
            own(to);
          }
        };
        walk("");
      };
      const restoreAside = async (): Promise<void> => {
        if (!aside) return;
        // A partial start may already have mounted the vault at the view: never remove a mountpoint's contents, and take the
        // plain folder's files in before giving up so a later run can finish from the vault.
        if (await mounted()) {
          try {
            keepAsideFiles();
            discardAside();
          } catch (e) {
            console.error(`updater: taking the plain secrets folder ${aside} into the mounted vault failed:`, errText(e));
          }
          return;
        }
        try {
          rmSync(paths.secrets, { recursive: true, force: true });
          renameSync(aside, paths.secrets);
          aside = null;
        } catch (e) {
          console.error(`updater: restoring the plain secrets folder from ${aside} failed:`, errText(e));
        }
      };
      // A vault never opened in this cutover is started and taken in before it can go: a run resumed after the unmount has its marker.
      // Either unit may be the one that serves it, and its ciphertext is not necessarily `paths.data/vault.enc`.
      let wasMounted = mountedBefore;
      const serving = units.find((u) => u.name === VAULT_UNIT && u.cipher && existsSync(join(u.cipher, "gocryptfs.conf")))
        ?? units.find((u) => u.cipher && existsSync(join(u.cipher, "gocryptfs.conf")));
      if (!wasMounted && marker === undefined && serving) {
        restore = [serving.name];
        await setAside();
        try {
          await startAgain(restore);
          if (!(await mounted())) throw new Error(`the old vault did not mount at ${paths.secrets}`);
        } catch (e) {
          // A vault that still cannot mount is reported with its exact reason, and its unit is reset so UnitFailed stops firing.
          await restoreAside();
          await resetFailed(units.map((u) => u.name));
          throw new Error(`the old vault could not mount at ${paths.secrets}: ${errText(e)}`);
        }
        wasMounted = true;
      }
      // Provision opens the vault, which takes in every file of the old one it has no row for: nothing of it is left only there.
      // The moved folder stays until its release is stopped: a running kernel may still have it bind-mounted, and a provision
      // that fails must leave that live directory in place.
      let copiedAside = false;
      if (wasMounted) {
        keepAsideFiles();
        copiedAside = true;
        await again();
      }
      if (wasMounted) for (const u of units) if (u.cipher) covered.add(u.cipher);
      // The pre-upgrade dump predates the table: a new one, holding the secrets, replaces it before the old vault goes, so a
      // restore never brings back a database whose secrets lived only in that vault. Made again while the old vault is still
      // there (it may have taken in more); marked done, so a run resumed after the unmount skips it.
      if (wasMounted || marker === undefined) {
        await backup();
        writeFileSync(backedUp, `${JSON.stringify({ ciphers: [...covered] })}\n`);
      }
      // Docker's requirement that the old vault be up: put back when a move rolls back, so a reboot never starts Docker without it.
      // Removed before the stop: stopping a required unit stops Docker even when another unit holds the view. Every unit that serves
      // the view loses that requirement, one left for its own cipher too: after the cutover it cannot mount the plain folder anyway.
      const dropins = candidates.map(({ name }) => join(etc, "systemd", "system", "docker.service.d", name.replace(/\.service$/, ".conf")));
      const savedDropins = dropins.filter((f) => existsSync(f)).map((f) => [f, readFileSync(f, "utf8")] as const);
      const restoreDropins = async () => {
        if (!savedDropins.length) return;
        for (const [f, text] of savedDropins) {
          mkdirSync(dirname(f), { recursive: true });
          writeWhole(f, text);
        }
        await ok(["systemctl", "daemon-reload"], "reloading systemd");
      };
      const removeDropins = async () => {
        const present = dropins.filter((f) => existsSync(f));
        if (!present.length) return;
        for (const f of present) rmSync(f, { force: true });
        await ok(["systemctl", "daemon-reload"], "reloading systemd");
      };
      if (await mounted()) {
        // Nothing may hold a file of the old vault's view while it goes: every service but Postgres stops, and starts again on the files
        // the vault writes. The launcher's boxes mount none of them and keep running (a stopped app stays down: `unless-stopped`).
        await stopCompose();
        // Its users are stopped and the vault holds the files: the moved plaintext copy can go.
        if (copiedAside) discardAside();
        try {
          // Docker no longer requires either vault (or stopping it would stop Docker), then the view goes.
          await removeDropins();
          const active: string[] = [];
          for (const { name } of candidates) if ((await run(["systemctl", "is-active", "--quiet", name])).code === 0) active.push(name);
          if (active.length) restore = active;
          // Every unit that serves the view, not only the active ones: a failed one can be what a previous rollback left holding a
          // stale mount, and one left for its own cipher could remount it under Restart= the moment the selected one goes. Its
          // files stay; only the run and the boot requirement go.
          for (const { name } of candidates) await ok(["systemctl", "disable", "--now", name], `stopping ${name}`);
          try {
            await poll("the old vault to unmount", UNMOUNT_WAIT_MS, async () => !(await mounted()), UNMOUNT_POLL_MS);
          } catch {
            const at = await mountedAt();
            throw new Error(`the old vault is still mounted at ${paths.secrets} after ${UNMOUNT_WAIT_MS / 1000} s: ${await holder(at)} (${await unitState(candidates.map((u) => u.name))})`);
          }
        } catch (e) {
          // Still mounted: the vault and everything starts again as it was, Docker's requirement included.
          let startError: unknown;
          try {
            await startAgain(restore);
          } catch (x) {
            startError = x;
          }
          await restoreDropins();
          if (await mounted()) await run([...compose, "up", "-d"]);
          if (startError) throw new Error(`${errText(e)}; starting the old vault again failed (${errText(startError)})`);
          throw e;
        }
      }
      // A run resumed after the unmount skips the start and import block. Its current marker names a vault whose dump covers
      // this view, and that vault took the moved folder in before the unmount: the view is rebuilt from the dump below, so the
      // plaintext copy beside it can go. A marker naming no cipher covers nothing, and the folder stays.
      if (!wasMounted && marker !== undefined && covered.size > 0) discardAside();
      mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
      if (process.getuid?.() === 0) chownSync(paths.secrets, UID, UID);
      chmodSync(paths.secrets, 0o700);
      try {
        await again();
      } catch (e) {
        // The files could not be written: the old vault is mounted again and everything starts on it as before (a service never
        // starts on a missing file, which Docker would make a folder). A failed start is reset and retried once the view is clear.
        for (const f of readdirSync(paths.secrets)) rmSync(join(paths.secrets, f), { recursive: true, force: true });
        let startError: unknown;
        try {
          await startAgain(restore);
        } catch (x) {
          startError = x;
        }
        await restoreDropins();
        if (await mounted()) await run([...compose, "up", "-d"]);
        if (startError) throw new Error(`${errText(e)}; starting the old vault again failed (${errText(startError)})`);
        throw e;
      }
      await ok([...compose, "up", "-d", "--remove-orphans"], `starting ${running.release} again`);
      await joinModuleNetworks().catch((e: unknown) => console.error("updater: joining the kernel to the module networks failed", e));
      // Docker must not require a unit that is about to be deleted, even when the view was already unmounted at the start.
      await removeDropins();
      // Last, so a run cut short is done again: each unit whose secrets the dump holds (or that has no ciphertext left to take in),
      // its sealed password, its folder and its recovery key. A vault it does not cover (the other cipher of two, or one left
      // behind by a cut-short run) stays whole.
      const vaulted = (u: (typeof units)[number]) => u.cipher !== null && existsSync(join(u.cipher, "gocryptfs.conf"));
      const removed = units.filter((u) => !vaulted(u) || (u.cipher !== null && covered.has(u.cipher)));
      const kept = [...candidates.filter((u) => !units.includes(u)), ...units.filter((u) => !removed.includes(u))];
      for (const { name } of removed) {
        const vault = name.replace(/\.service$/, "");
        for (const f of [join(etc, "systemd", "system", name), join(etc, "credstore.encrypted", vault), join(home, `${vault}-recovery.txt`)]) rmSync(f, { force: true });
      }
      // Only a folder that holds a vault's config is a ciphertext dir: an `ExecStart` option's own path is not one, and is left alone.
      for (const dir of ciphers.filter((c) => covered.has(c))) rmSync(dir, { recursive: true, force: true });
      // A kept vault keeps the marker naming what the dump holds: a later start must not read it as the whole cutover.
      if (!kept.length) rmSync(backedUp, { force: true });
      await ok(["systemctl", "daemon-reload"], "reloading systemd");
      // Every unit that serves the view is reset, kept ones too, as is any vault name systemd still holds loaded after its file went:
      // a failed state cannot keep UnitFailed firing.
      await resetFailed([...new Set([...candidates.map((u) => u.name), ...(await resetMissing())])]);
      const took = removed.map((u) => (u.cipher ? `${u.name} from ${u.cipher}` : u.name));
      const keptLine = kept.map((u) => `${u.name} (${u.cipher ?? "no cipher"})`).join(", ");
      return `the secrets now live in the database; removed ${took.length} ${took.length === 1 ? "vault unit" : "vault units"}${took.length ? ` (${took.join(", ")})` : ""}${kept.length ? `; left ${keptLine} in place` : ""}`;
      };
      try {
        const line = await tidySecretsNow();
        if (line) record("complete", line);
        return line;
      } catch (e) {
        record("failed", errText(e));
        throw e;
      }
    },

    // Into an empty database, never a `--clean` restore: that would leave the migration's new objects behind. `from` reads another
    // folder (a backup being restored) without its dump being copied over this server's own first. The dump and its roles are
    // checked against their record before anything is dropped; only a dump of the older layout may have no record.
    async restoreDump(x: { roles?: boolean; from?: string } = {}) {
      // Absolute: Docker reads a relative bind source as a volume name.
      const dir = resolve(x.from ?? paths.dumps);
      const g = generationIn(dir);
      if (!g) throw new Error(`there is no dump in ${dir} to restore`);
      const rec = readRecord(g);
      if (rec) await checkGeneration(g, rec);
      else if (g.name) throw new Error(`the dump ${g.name} has no record: it was never whole`);
      // The tool container reads the dump's table of contents before anything is dropped, so a mount it cannot open fails here.
      // (It also ends a restore or dump a killed updater left running there.)
      await pgTool([`${g.dump}:/db:ro`], "pg_restore -l /db > /dev/null", "reading the dump");
      // The roles the dump's owners and grants name, as they were (a migration since may have renamed or dropped one). A record
      // from before roles were kept has none: this cluster's own roles stand.
      if (x.roles !== false && existsSync(g.roles)) await inPg(`psql -v ON_ERROR_STOP=1 -q -U ${USER} -d postgres`, "restoring the roles", { stdinFile: g.roles });
      await inPg(`dropdb -U ${USER} --force --if-exists ${DB}`, "dropping the database");
      // --create from template1 (never the dropped database, even when it is named postgres) recreates the database with its archived
      // privileges (the baseline migration revokes PUBLIC's CONNECT). Either format, a folder or the older single file, in parallel.
      await pgTool([`${g.dump}:/db:ro`], 'pg_restore -j "$1" -d template1 --create --exit-on-error /db', "pg_restore", [String(JOBS)]);
    },

    async migrate(image) {
      await run(["docker", "rm", "-f", MIGRATOR]);
      await ok(["docker", "run", "--rm", "--name", MIGRATOR, "--network", network, "--env-file", join(paths.opt, "kernel.env"), image, "migrate"], "migrate");
    },

    async migrationEnded() {
      await poll("the migrator to end", 10 * 60_000, async (left) => (await ok(["docker", "ps", "-q", "--filter", `name=^${MIGRATOR}$`], "listing the migrator", { timeoutMs: left })).out.trim() === "");
    },

    async installedSchema() {
      // Two statements: a relation that does not exist fails at parse time, so its absence is checked first.
      const psql = `psql -U ${USER} -d ${DB} -tAc`;
      // A failed first query is an error, never "absent": only an explicit `f` reads as schema 0. A ledger from before the
      // baseline (ADR 0031) also reads 0.
      const count = `select count(*) from core_meta.migrations where exists (select 1 from core_meta.migrations where name = '${BASELINE_MIGRATION}')`;
      const r = await inPg(
        `has=$(${psql} "select to_regclass('core_meta.migrations') is not null") || exit 1; if [ "$has" = t ]; then ${psql} "${count}"; elif [ "$has" = f ]; then echo 0; else exit 1; fi`,
        "reading the installed schema",
      );
      const n = Number(r.out.trim());
      if (!Number.isInteger(n)) throw new Error(`the installed schema read as "${r.out.trim()}"`);
      return n;
    },

    async up(release: CoreManifest, x: { force?: boolean; core?: boolean } = {}) {
      const s = await o.state();
      await render(release, s.exposure, s.foreignEnabled ?? [], s.launcher, s.front, s.foreignEnv ?? {}, s.moduleServices ?? []);
      await loadProfiles();
      if (s.launcher) await networkUp();
      // `core`: only the release's own services; the modules' stay down until the reopen decision (writers quiesced for a dump).
      const only = x.core ? (await services()).filter((n) => RESERVED.has(n)) : [];
      await ok([...compose, "up", "-d", ...(x.core ? [] : ["--remove-orphans"]), ...(x.force ? ["--force-recreate"] : []), ...only], `starting ${release.release}`);
      // The health tick joins again within a minute, so an upgrade is not held on it.
      await joinModuleNetworks().catch((e: unknown) => console.error("updater: joining the kernel to the module networks failed", e));
      await o.afterUp?.();
    },

    /** A clean host (or one whose containers are gone): the compose file written and Postgres running, so the upgrade's preflight can
     * read the schema and size before anything else starts. */
    async bootstrap(release: CoreManifest) {
      const s = await o.state();
      // A host that already has its compose file keeps the running release's definition: only Postgres is brought up from it. The
      // target's topology is published by the upgrade itself, at its start phase.
      if (!existsSync(composeFile)) await render(release, s.exposure, [], s.launcher, s.front, {}, [], undefined, false);
      // Compose waits on Postgres's own healthcheck (pg_isready).
      await ok([...compose, "up", "-d", "--wait", "--wait-timeout", "120", pgService], "starting postgres");
    },

    /** The compose file again for the running release (written by the last `up`) and another exposure: a mode switch or a changed
     * foreign module set. The caller starts what changed. */
    async rerender(e: Exposure, foreignEnabled?: string[], foreignEnv?: Record<string, Record<string, string>>, moduleServices?: ModuleServiceSpec[]) {
      const running = CoreManifest.parse(JSON.parse(readFileSync(join(paths.opt, "manifest.json"), "utf8")));
      const s = await o.state();
      await render(running, e, foreignEnabled ?? s.foreignEnabled ?? [], s.launcher, s.front, foreignEnv ?? s.foreignEnv ?? {}, moduleServices ?? s.moduleServices ?? []);
    },
    joinModuleNetworks,
    reconcilePlacement,

    // Both read the board's route, not a process in the kernel's container (a `compose exec` costs about a second a read).
    async prepared(timeoutMs) {
      await poll("the held kernel to report prepared", timeoutMs, async (left) => {
        const s = (await board(left)).state;
        return s.state === "ready" || (s.state === "held" && s.prepared !== undefined);
      });
    },

    // On the target image like `migrate`, so it works while the kernel container is down; the image is the one in the compose
    // file `started` rendered, and its release must be the one asked for.
    async open(release) {
      const text = readFileSync(composeFile, "utf8");
      const doc = Services.parse(JSON.parse(text.slice(HEADER.length)));
      if (doc.services.kernel.environment.AIDENHQ_RELEASE !== release) throw new Error(`the rendered compose file is for ${doc.services.kernel.environment.AIDENHQ_RELEASE}, not ${release}`);
      await run(["docker", "rm", "-f", OPENER]);
      await ok(["docker", "run", "--rm", "--name", OPENER, "--network", network, "--env-file", join(paths.opt, "kernel.env"), doc.services.kernel.image, "open", "--release", release], "open");
    },

    async ready(timeoutMs) {
      await poll("/ready to answer 200", timeoutMs, async (left) => (await board(left)).state.state === "ready");
    },

    probes: {
      board: async () => {
        const s = (await board()).state;
        return s.state === "ready" ? s.release : null;
      },
      // The boxes the last resume started, each where the launcher's health look reads it (`appAddress` in launcher/apps-docker.ts):
      // its `aidenhq.health` path at its `aidenhq.health-port` (else its `aidenhq.port`), on its own address or, with an
      // `aidenhq.health-service`, on that service's container (`<box>_<service>`, the launcher's `serviceContainer`). Any HTTP
      // answer counts, since an app's health path may want a sign-in; a box that is not running does not answer.
      apps: async () => {
        if (!resumed.length) return null;
        const label = (k: string) => `{{index .Config.Labels "${k}"}}`;
        const ipOf = "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}";
        const fmt = `{{.Name}}|{{.State.Running}}|${label("aidenhq.port")}|${label("aidenhq.health")}|${label("aidenhq.health-port")}|${label("aidenhq.health-service")}|${ipOf}`;
        // A box removed since its record (a redeploy) is not inspected: it is no longer this update's to wait for.
        const lines = (await run(["docker", "inspect", "--format", fmt, ...resumed], { timeoutMs: PROBE_MS })).out.split("\n").filter((l) => l.trim());
        if (!lines.length) return null;
        const first = (ips: string) => ips.trim().split(" ")[0] ?? "";
        const answers = await Promise.all(
          lines.map(async (l) => {
            const [name = "", running = "", port = "", health = "", healthPort = "", healthService = "", ips = ""] = l.trim().split("|");
            if (running !== "true") return false;
            // A service box with no serving port (a sidecar): running is all it does.
            if (!port) return true;
            const at = healthService ? first((await run(["docker", "inspect", "--format", ipOf, `${name.replace(/^\//, "")}_${healthService}`], { timeoutMs: PROBE_MS })).out) : first(ips);
            if (!at) return false;
            try {
              await (await get(`http://${at}:${healthPort || port}${health.startsWith("/") ? health : "/"}`, { redirect: "manual", signal: AbortSignal.timeout(2_000) })).body?.cancel();
              return true;
            } catch {
              // No answer yet: the next read asks again.
              return false;
            }
          }),
        );
        return answers.every(Boolean);
      },
      // The first agent attempt the kernel started since then.
      claimed: async (since) => {
        const r = await inPg(`psql -U ${USER} -d ${DB} -tAc "select extract(epoch from min(started_at)) from core.attempts where started_at >= '${new Date(since).toISOString()}'"`, "reading the first attempt", { timeoutMs: PROBE_MS });
        const t = Number(r.out.trim());
        return r.out.trim() && Number.isFinite(t) ? new Date(t * 1000).toISOString() : null;
      },
    },

    async disk() {
      mkdirSync(paths.data, { recursive: true });
      const s = statfsSync(paths.data);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    },

    async dbBytes() {
      const r = await inPg(`psql -U ${USER} -d ${DB} -tAc "select pg_database_size(current_database())"`, "reading the database size");
      return Number(r.out.trim());
    },

    // The registry's compressed layer sizes for every image not already on this host. Layers shared with an image already here
    // are counted again: the estimate errs on the side of refusing.
    async missingImageBytes(images) {
      let total = 0;
      for (const ref of images) {
        if ((await run(["docker", "image", "inspect", ref])).code === 0) continue;
        const arch = process.arch === "arm64" ? "arm64" : "amd64";
        const index = z.object({ manifests: z.array(z.object({ digest: z.string(), platform: z.object({ os: z.string(), architecture: z.string() }).optional() })).optional() });
        const raw = JSON.parse((await ok(["docker", "buildx", "imagetools", "inspect", "--raw", ref], `reading ${ref}`)).out);
        const picked = index.parse(raw).manifests?.find((m) => m.platform?.os === "linux" && m.platform.architecture === arch);
        const single = picked ? JSON.parse((await ok(["docker", "buildx", "imagetools", "inspect", "--raw", `${ref.split("@")[0]}@${picked.digest}`], `reading ${ref}`)).out) : raw;
        const m = z.object({ config: z.object({ size: z.number() }), layers: z.array(z.object({ size: z.number() })) }).parse(single);
        total += m.config.size + m.layers.reduce((n, l) => n + l.size, 0);
      }
      return total;
    },

    // The ladder's settle rung (`cache: false`) or its reserve rung: every image the current and previous manifests name stays.
    async prune(keep, x = {}) {
      const out = await reclaim(x.cache === false ? "settle" : "reserve", { run, now, keep: releaseDigests(keep), preparing: launcherPreparing(paths.data) });
      if (out.problems.length) throw new Error(out.problems.join("; "));
    },
    async capBuildCache(tight) {
      const problems = await pruneBuildCache(run, tight ? "all" : "ceiling");
      if (problems.length) throw new Error(problems.join("; "));
    },
  };
  // The server-only steps are this host's own.
  return Object.assign(host, { server: host });
}

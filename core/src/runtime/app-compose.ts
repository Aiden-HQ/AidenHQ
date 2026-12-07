import { posix } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { HostRefused } from "../modhost/index.ts";

// An app folder's compose file, as legacy apps-mcp read it (`docker compose config --env-file /dev/null`, then its sandbox
// policy): what core takes from its one service. The build's context, Dockerfile, stage and args; the run's environment
// (env_file first, `environment` over it), root filesystem, tmpfs mounts, command, entrypoint, user and working directory.
// The platform's own keys (ports, restart, healthcheck, labels, capabilities, security options…) are the platform's, as legacy
// overrode them. The text is the repository's: data, checked here, never run.

type ComposeBuild = { context: string; dockerfile?: string; target?: string; args: Record<string, string> };
export const ComposeRun = z.strictObject({
  // The platform's own AIDENHQ_* values are never the file's (AIDENHQ_ANONYMOUS would open the app to unsigned callers).
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).refine((k) => !k.startsWith("AIDENHQ_"), "an AIDENHQ_ variable is the platform's"), z.string()),
  read_only: z.literal(true).optional(),
  tmpfs: z.array(z.string().regex(/^\/[A-Za-z0-9._/-]{0,200}(:[a-z0-9=,]{1,100})?$/)).max(8).optional(),
  // Absent: the image's own; an empty list clears it.
  command: z.array(z.string()).max(256).optional(),
  entrypoint: z.array(z.string()).max(256).optional(),
  user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,31})?$/).optional(),
  working_dir: z.string().regex(/^\/[A-Za-z0-9._/-]{0,200}$/).optional(),
  // The port the service listens on inside its container (its published port's target; the host side is the platform's).
  port: z.number().int().min(1).max(65535).optional(),
});
export type ComposeRun = z.infer<typeof ComposeRun>;
export type Compose = { build?: ComposeBuild; run: ComposeRun };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TMPFS_OPT = /^(rw|ro|nosuid|nodev|noexec|size=[0-9]+[kmg]?|mode=[0-7]{3,4})$/;
// The keys legacy's policy let through that are the platform's here (read and dropped), and the ones ported.
const PLATFORM = new Set(["image", "ports", "expose", "restart", "healthcheck", "labels", "cap_drop", "cap_add", "security_opt", "init", "stop_grace_period", "stop_signal", "deploy", "mem_limit", "memswap_limit", "cpus", "pids_limit", "networks", "hostname", "pull_policy", "depends_on", "ulimits", "shm_size", "tty", "stdin_open", "platform", "profiles", "dns", "runtime"]);
const PORTED = new Set(["build", "environment", "env_file", "read_only", "tmpfs", "command", "entrypoint", "user", "working_dir", "volumes"]);
const BUILD_KEYS = new Set(["context", "dockerfile", "args", "target"]);

const refuse = (why: string): never => {
  throw new HostRefused(`the app's compose file: ${why}`);
};

/** Compose's interpolation of one value against an empty environment (legacy's `--env-file /dev/null`), or an env file's
 * values read so far: `${X:-d}`, `${X-d}`, `${X:+a}`, `${X+a}` and `${X:?e}` (which refuses) as compose reads them, defaults
 * nested, `$$` is a `$`. */
function interpolate(text: string, vars: Record<string, string> = {}): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch !== "$") {
      out += ch;
      i++;
      continue;
    }
    const next = text.charAt(i + 1);
    if (next === "$") {
      out += "$";
      i += 2;
    } else if (next === "{") {
      // The matching brace, past any nested `${…}` in a default.
      let depth = 1;
      let j = i + 2;
      for (; j < text.length && depth > 0; j++) {
        if (text.charAt(j) === "{") depth++;
        else if (text.charAt(j) === "}") depth--;
      }
      if (depth > 0) refuse(`${text.slice(i, i + 40)} has no closing brace`);
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([\s\S]*))?$/.exec(text.slice(i + 2, j - 1));
      if (!m) refuse(`${text.slice(i, Math.min(j, i + 40))} is not a variable`);
      const [, name = "", op, word = ""] = m ?? [];
      const v = vars[name];
      const set = op?.startsWith(":") ? Boolean(v) : v !== undefined;
      if (op === "-" || op === ":-") out += set ? (v ?? "") : interpolate(word, vars);
      else if (op === "+" || op === ":+") out += set ? interpolate(word, vars) : "";
      else if (op === "?" || op === ":?") out += set ? (v ?? "") : refuse(`\${${name}} is required (${word || "unset"}), and nothing sets it here`);
      else out += v ?? "";
      i = j;
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i + 1));
      // A lone `$` is kept, as compose keeps it.
      if (!m) out += "$";
      else out += vars[m[0]] ?? "";
      i += 1 + (m?.[0].length ?? 0);
    }
  }
  return out;
}
// Every string value of the parsed document, keys left as written (compose interpolates values).
const interpolated = (v: unknown): unknown =>
  typeof v === "string" ? interpolate(v) : Array.isArray(v) ? v.map(interpolated) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, interpolated(x)])) : v;

/** A compose command or entrypoint as argv: a list as is, a string split as compose does (quotes and backslashes, no shell). */
function argv(v: unknown, what: string): string[] {
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" || typeof x === "number" ? String(x) : refuse(`${what} holds a value that is not text`)));
  if (typeof v !== "string") return refuse(`${what} is not text or a list`);
  const out: string[] = [];
  let cur: string | undefined;
  let quote: string | undefined;
  for (let i = 0; i < v.length; i++) {
    const ch = v.charAt(i);
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < v.length) cur = `${cur ?? ""}${v.charAt(++i)}`;
      else cur = `${cur ?? ""}${ch}`;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur ??= "";
    } else if (ch === "\\" && i + 1 < v.length) cur = `${cur ?? ""}${v.charAt(++i)}`;
    else if (/\s/.test(ch)) {
      if (cur !== undefined) out.push(cur);
      cur = undefined;
    } else cur = `${cur ?? ""}${ch}`;
  }
  if (quote) refuse(`${what} has an unclosed quote`);
  if (cur !== undefined) out.push(cur);
  return out;
}

// A map or a KEY=VALUE list. A key with no value takes the host's, which is unset here: null (it unsets an env_file's value).
const pairs = (v: unknown, what: string): Record<string, string | null> => {
  const out: Record<string, string | null> = {};
  const put = (k: string, x: unknown) => {
    if (!ENV_NAME.test(k)) refuse(`${what} ${k.slice(0, 40)} is not a variable name`);
    if (x === null || x === undefined) {
      out[k] = null;
      return;
    }
    if (typeof x !== "string" && typeof x !== "number" && typeof x !== "boolean") refuse(`${what} ${k} is not a plain value`);
    out[k] = String(x);
  };
  if (Array.isArray(v)) {
    for (const e of v) {
      if (typeof e !== "string") refuse(`${what} holds a value that is not text`);
      const s = String(e);
      const at = s.indexOf("=");
      if (at === -1) put(s, null);
      else put(s.slice(0, at), s.slice(at + 1));
    }
  } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) put(k, x);
  else if (v !== undefined && v !== null) refuse(`${what} is not a map or a list`);
  return out;
};

/** An env file as compose reads it: KEY=VALUE lines, `#` comments, `export ` allowed, one level of matching quotes removed. */
function envFile(text: string, what: string, prior: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*export\s+/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    const k = (at === -1 ? line : line.slice(0, at)).trim();
    if (!ENV_NAME.test(k)) refuse(`${what}: ${k.slice(0, 40)} is not a variable name`);
    if (at === -1) continue;
    const value = line.slice(at + 1).trim();
    // A quoted value ends at its closing quote (a comment may follow): single-quoted is literal, double-quoted interpolated;
    // an unquoted one ends at ` #` and is interpolated. References read the file's earlier values (and earlier files').
    const q = value.charAt(0);
    const close = q === "'" || q === '"' ? value.indexOf(q, 1) : -1;
    const v = close > 0 ? (q === "'" ? value.slice(1, close) : interpolate(value.slice(1, close), { ...prior, ...out })) : interpolate(value.replace(/\s+#.*$/, ""), { ...prior, ...out });
    out[k] = v;
  }
  return out;
}

/** A path relative to `from` inside the repository: never absolute, never out of it. Returns it relative to the repo root. */
function inRepo(from: string, p: string, what: string): string {
  if (posix.isAbsolute(p) || /[\0\n\r\\]/.test(p) || p.startsWith("~") || p.includes("$") || p.split("/").includes("..")) refuse(`${what} ${p.slice(0, 80)} must be a plain relative path`);
  const n = posix.normalize(posix.join(from, p)).replace(/\/$/, "") || ".";
  return n;
}

/**
 * The app's one service, from its compose file at `dir` (relative to the repository root). `read` gives an env file's text at
 * the same commit (undefined: no such file). More than one service is a multi-service app, not run here yet.
 */
export async function parseCompose(text: string, dir: string, read: (path: string) => Promise<string | undefined>): Promise<Compose> {
  const raw = z.record(z.string(), z.unknown()).catch({}).parse(parse(text, { merge: true }) ?? {});
  for (const k of ["include", "secrets", "configs"]) if (raw[k] !== undefined) refuse(`top-level \`${k}\` is not supported: use one compose file and the app's secrets`);
  const services = z.record(z.string(), z.record(z.string(), z.unknown())).catch({}).parse(raw.services ?? {});
  const names = Object.keys(services);
  if (names.length !== 1) refuse(names.length ? `${names.length} services: an app runs one service here (multi-service apps are not run yet)` : "no service");
  const [[name, declared] = ["", {}]] = Object.entries(services);
  // Legacy refused these before resolving anything: they read files outside what policy checks.
  for (const k of ["extends", "label_file"]) if (declared[k] !== undefined) refuse(`${name}: \`${k}\` is not supported`);
  for (const k of Object.keys(declared)) if (!PORTED.has(k) && !PLATFORM.has(k)) refuse(`${name}: \`${k}\` is not supported`);
  // env_file paths are taken as written (legacy refused interpolated ones), every other value interpolated.
  const files = declared.env_file === undefined ? [] : (Array.isArray(declared.env_file) ? declared.env_file : [declared.env_file]).map((f) => {
    const e = z.union([z.string(), z.object({ path: z.string(), required: z.boolean().optional() }).loose()]).safeParse(f);
    return e.success ? (typeof e.data === "string" ? { path: e.data, required: true } : { path: e.data.path, required: e.data.required !== false }) : refuse("env_file is not a path");
  });
  const svc = z.record(z.string(), z.unknown()).parse(interpolated(declared));

  // A service that only names an image runs no build of this folder; deploy a digest-pinned image instead.
  if (svc.build === undefined && svc.image !== undefined) refuse(`${name} names an image and no build: deploy the image digest-pinned (app_deploy image), or give the service a build`);
  let build: ComposeBuild | undefined;
  if (typeof svc.build === "string") build = { context: inRepo(dir, svc.build, "build context"), args: {} };
  else if (svc.build !== undefined) {
    const parsed = z.record(z.string(), z.unknown()).safeParse(svc.build);
    if (!parsed.success) refuse("build is not a folder or a map");
    const b = parsed.data ?? {};
    for (const k of Object.keys(b)) if (!BUILD_KEYS.has(k)) refuse(`build \`${k}\` is not supported`);
    const context = inRepo(dir, String(b.context ?? "."), "build context");
    // The launcher receives the context alone: the Dockerfile must be inside it.
    const dockerfile = b.dockerfile === undefined ? undefined : posix.relative(context, inRepo(context, String(b.dockerfile), "dockerfile"));
    if (dockerfile !== undefined && (dockerfile === "" || dockerfile.startsWith(".."))) refuse("the dockerfile must be inside the build context");
    const target = b.target === undefined ? undefined : String(b.target);
    if (target !== undefined && !TARGET.test(target)) refuse(`build target ${target.slice(0, 40)} is not a plain stage name`);
    build = { context, ...(dockerfile && dockerfile !== "Dockerfile" ? { dockerfile } : {}), ...(target ? { target } : {}), args: Object.fromEntries(Object.entries(pairs(b.args, "build arg")).filter((e): e is [string, string] => e[1] !== null)) };
  }

  const env: Record<string, string> = {};
  for (const f of files) {
    const text = await read(inRepo(dir, f.path, "env_file"));
    if (text === undefined && f.required) refuse(`env_file ${f.path} is not in the repository`);
    if (text !== undefined) Object.assign(env, envFile(text, `env_file ${f.path}`, env));
  }
  for (const [k, v] of Object.entries(pairs(svc.environment, "environment"))) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  for (const k of Object.keys(env)) if (k.startsWith("AIDENHQ_")) delete env[k];
  const run: ComposeRun = { env };
  // Compose reads an interpolated "true" as true.
  const ro = svc.read_only;
  if (ro === true || ro === "true") run.read_only = true;
  else if (ro !== undefined && ro !== false && ro !== "false") refuse("read_only is not true or false");
  if (svc.tmpfs !== undefined) {
    run.tmpfs = (Array.isArray(svc.tmpfs) ? svc.tmpfs : [svc.tmpfs]).map((t) => {
      const [path = "", opts] = String(t).split(":");
      if (!/^\/[A-Za-z0-9._/-]{0,200}$/.test(path) || path.split("/").includes("..") || (opts !== undefined && !opts.split(",").every((x) => TMPFS_OPT.test(x)))) refuse(`tmpfs ${String(t).slice(0, 80)} is not a plain path with plain options`);
      return opts ? `${path}:${opts}` : path;
    });
  }
  // `null` leaves the image's own, as compose reads it; an empty one clears it.
  if (svc.command !== undefined && svc.command !== null) run.command = argv(svc.command, "command");
  // docker run can't clear an image's CMD: an empty command fails here rather than run the image's own.
  if (run.command?.length === 0) refuse("an empty command is not supported: name the command to run");
  if (svc.entrypoint !== undefined && svc.entrypoint !== null) run.entrypoint = argv(svc.entrypoint, "entrypoint");
  if (svc.user !== undefined) run.user = String(svc.user);
  if (svc.working_dir !== undefined) run.working_dir = String(svc.working_dir);
  const ports = Array.isArray(svc.ports) ? svc.ports : [];
  if (ports.length > 1) refuse("a second published port: an app publishes only its own port");
  const p = ports[0];
  if (p !== undefined) {
    const long = z.object({ target: z.unknown() }).loose().safeParse(p);
    const target = long.success ? Number(long.data.target) : Number(String(p).split(":").pop()?.split("/")[0]);
    if (!Number.isInteger(target) || target < 1 || target > 65535) refuse(`port ${String(typeof p === "object" ? JSON.stringify(p) : p).slice(0, 40)} names no container port`);
    run.port = target;
  }
  // An app's data lives in its declared data volume (stateful: true, at /data); a compose volume is not mapped onto it.
  if (Array.isArray(svc.volumes) ? svc.volumes.length : svc.volumes !== undefined) refuse("`volumes` is not supported: declare stateful: true on the app, and its data is kept across deploys at /data");
  const parsed = ComposeRun.safeParse(run);
  if (!parsed.success) refuse(`${parsed.error.issues[0]?.path.join(".") ?? "a value"}: ${parsed.error.issues[0]?.message ?? "not allowed"}`);
  return { ...(build ? { build } : {}), run };
}

import { posix } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { APP_SERVICES_MAX, AppHealthcheck, AppService, AppVolume, PinnedImage, ServiceName } from "../../launcher/protocol.ts";
import { HostRefused } from "../modhost/index.ts";

// An app folder's compose file, as legacy apps-mcp read it (`docker compose config --env-file /dev/null`, then its sandbox
// policy) and ran it (`docker compose up`): every service a container of the app's generation. Per service: its build's
// context, Dockerfile, stage and args, or the image it pulls; its environment (env_file first, `environment` over it), root
// filesystem, tmpfs mounts, volumes, command, entrypoint, user and working directory; its start order (`depends_on`). The
// platform's own keys (ports, healthcheck, labels, capabilities, security options…) are the platform's, as legacy overrode
// them. The text is the repository's: data, checked here, never run.

type ComposeBuild = { context: string; dockerfile?: string; target?: string; args: Record<string, string> };
const EnvMap = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).refine((k) => !k.startsWith("AIDENHQ_"), "an AIDENHQ_ variable is the platform's"), z.string());
const Volume = z.strictObject({ name: AppVolume.shape.name, target: AppVolume.shape.target, read_only: z.literal(true).optional() });
// One service's container settings, as kept with the generation.
const Settings = {
  // The platform's own AIDENHQ_* values are never the file's (AIDENHQ_ANONYMOUS would open the app to unsigned callers).
  env: EnvMap,
  read_only: z.literal(true).optional(),
  tmpfs: z.array(z.string().regex(/^\/[A-Za-z0-9._/-]{0,200}(:[a-z0-9=,]{1,100})?$/)).max(8).optional(),
  // Absent: the image's own; an empty list clears it.
  command: z.array(z.string()).max(256).optional(),
  entrypoint: z.array(z.string()).max(256).optional(),
  user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,31})?$/).optional(),
  working_dir: z.string().regex(/^\/[A-Za-z0-9._/-]{0,200}$/).optional(),
  volumes: z.array(Volume).max(16).optional(),
};
// Another service of the app, its image resolved (built here, or pulled and pinned by digest), as kept with the generation.
export const ComposeService = z.strictObject({ name: ServiceName, image: PinnedImage, ...Settings, restart: AppService.shape.restart, late: z.literal(true).optional(), wait: AppService.shape.wait, health: AppService.shape.health });
export type ComposeService = z.infer<typeof ComposeService>;
// The main service's settings (a single-service app's are only these), and a multi-service app's main name and others.
export const ComposeRun = z.strictObject({
  ...Settings,
  // The port the service listens on inside its container (its published port's target; the host side is the platform's).
  port: z.number().int().min(1).max(65535).optional(),
  service: ServiceName.optional(),
  services: z.array(ComposeService).max(APP_SERVICES_MAX - 1).optional(),
  // A later service waits for the main service to be healthy.
  main_wait: z.literal(true).optional(),
});
export type ComposeRun = z.infer<typeof ComposeRun>;
type Run = Omit<ComposeRun, "service" | "services" | "main_wait">;
// One service as the file says it: built from a folder of the repository, or an image pulled by its reference.
export type ComposePart = { name: string; build?: ComposeBuild; image?: string; run: Run; restart?: string; late?: true; wait?: "healthy" | "completed"; health?: z.infer<typeof AppHealthcheck> };
// The main service (the one publishing the app's port) and the others in the order they start.
// `mainWait`: a later service waits for the main service to be healthy.
export type Compose = { main: ComposePart; others: ComposePart[]; mainWait?: true };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TMPFS_OPT = /^(rw|ro|nosuid|nodev|noexec|size=[0-9]+[kmg]?|mode=[0-7]{3,4})$/;
// An image reference a service pulls (a tag or a digest): never an option to docker.
const IMAGE_REF = /^[a-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
// The keys legacy's policy let through that are the platform's here (read and dropped), and the ones ported (a healthcheck is
// the main service's platform's own: only the others' run).
const PLATFORM = new Set(["ports", "expose", "labels", "cap_drop", "cap_add", "security_opt", "init", "stop_grace_period", "stop_signal", "deploy", "mem_limit", "memswap_limit", "cpus", "pids_limit", "networks", "hostname", "pull_policy", "ulimits", "shm_size", "tty", "stdin_open", "platform", "profiles", "dns", "runtime"]);
const PORTED = new Set(["build", "image", "environment", "env_file", "read_only", "tmpfs", "command", "entrypoint", "user", "working_dir", "volumes", "depends_on", "restart", "healthcheck"]);
const BUILD_KEYS = new Set(["context", "dockerfile", "args", "target"]);
// A top-level volume's keys: a plain local volume of the app's own (legacy refused an external, named or driver-backed one).
const VOLUME_KEYS = new Set(["driver", "labels"]);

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


/** An image reference as the Docker Hub resolves it: lower-cased, without its docker.io host aliases or library/ prefix (legacy). */
const imageName = (ref: string): string => ref.toLowerCase().replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, "").replace(/^library\//, "");

// depends_on's two forms: a list of names, or a map of names to their condition (compose's default: started).
type After = { name: string; condition: "started" | "healthy" | "completed" };
const CONDITIONS: Record<string, After["condition"]> = { service_started: "started", service_healthy: "healthy", service_completed_successfully: "completed" };
const afterOf = (v: unknown, what: string): After[] => {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? { name: x, condition: "started" as const } : refuse(`${what} holds a value that is not a service name`)));
  if (typeof v !== "object") return refuse(`${what} is not a list or a map`);
  return Object.entries(v).map(([name, c]) => {
    const raw = z.object({ condition: z.string().optional() }).loose().catch({}).parse(c ?? {}).condition ?? "service_started";
    return { name, condition: CONDITIONS[raw] ?? refuse(`${what}: condition ${raw.slice(0, 40)} is not service_started, service_healthy or service_completed_successfully`) };
  });
};

// A compose healthcheck as `docker run`'s flags take it: its command as one shell line (`CMD` arguments quoted), or none.
const quote = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`;
function healthcheckOf(svc: string, v: unknown): z.infer<typeof AppHealthcheck> | undefined {
  if (v === undefined || v === null) return undefined;
  const h = z.object({ test: z.union([z.string(), z.array(z.string())]).optional(), disable: z.unknown().optional(), interval: z.string().optional(), timeout: z.string().optional(), retries: z.union([z.number(), z.string()]).optional(), start_period: z.string().optional() }).strict().safeParse(v);
  if (!h.success) refuse(`${svc}: healthcheck \`${h.error.issues[0]?.path.join(".") ?? "a key"}\` is not supported`);
  const d = h.data ?? {};
  const t = d.test;
  const cmd = d.disable === true || d.disable === "true" || (Array.isArray(t) && t[0] === "NONE") ? null
    : t === undefined ? undefined
    : typeof t === "string" ? t
    : Array.isArray(t) && t[0] === "CMD-SHELL" ? t.slice(1).join(" ")
    : Array.isArray(t) && t[0] === "CMD" ? t.slice(1).map(quote).join(" ")
    : refuse(`${svc}: healthcheck test is not CMD, CMD-SHELL, NONE or a command line`);
  const out = { ...(cmd !== undefined ? { cmd } : {}), ...(d.interval ? { interval: d.interval } : {}), ...(d.timeout ? { timeout: d.timeout } : {}), ...(d.retries !== undefined ? { retries: Number(d.retries) } : {}), ...(d.start_period ? { startPeriod: d.start_period } : {}) };
  const ok = AppHealthcheck.safeParse(out);
  return ok.success ? ok.data : refuse(`${svc}: healthcheck ${ok.error.issues[0]?.path.join(".") ?? ""}: ${ok.error.issues[0]?.message ?? "not allowed"}`);
}

/** One service's mounts: named and anonymous volumes, and long-form tmpfs ones. A host path is refused: an app's files come from its image. */
function mounts(svc: string, v: unknown, declared: Set<string>): { volumes: z.infer<typeof Volume>[]; tmpfs: string[] } {
  const volumes: z.infer<typeof Volume>[] = [], tmpfs: string[] = [];
  const named = (source: string, target: string, ro: boolean) => {
    if (/^[./~]/.test(source)) refuse(`${svc}: volume ${source.slice(0, 80)} is a host path: an app's files come from its image; keep data in a named volume`);
    if (!declared.has(source)) refuse(`${svc}: volume ${source.slice(0, 80)} is not declared under the file's top-level volumes`);
    volumes.push({ name: source, target, ...(ro ? { read_only: true as const } : {}) });
  };
  for (const e of Array.isArray(v) ? v : v === undefined || v === null ? [] : refuse(`${svc}: volumes is not a list`)) {
    if (typeof e === "string") {
      const parts = e.split(":");
      if (parts.length === 1) volumes.push({ target: parts[0] ?? "" });
      else if (parts.length <= 3) {
        const [source = "", target = "", mode] = parts;
        if (mode !== undefined && !/^(ro|rw)$/.test(mode)) refuse(`${svc}: volume ${e.slice(0, 80)}'s mode ${mode.slice(0, 20)} is not ro or rw`);
        named(source, target, mode === "ro");
      } else refuse(`${svc}: volume ${e.slice(0, 80)} is not source:target[:mode]`);
      continue;
    }
    const long = z.object({ type: z.string().optional(), source: z.string().optional(), target: z.string(), read_only: z.unknown().optional() }).loose().safeParse(e);
    if (!long.success) refuse(`${svc}: a volume is not a string or a map with a target`);
    const { type = "volume", source, target, read_only } = long.data ?? { target: "" };
    for (const k of Object.keys(long.data ?? {})) if (!["type", "source", "target", "read_only", "volume", "tmpfs"].includes(k)) refuse(`${svc}: volume \`${k}\` is not supported`);
    if (type === "tmpfs") tmpfs.push(target);
    else if (type === "volume" && source === undefined) volumes.push({ target, ...(read_only === true || read_only === "true" ? { read_only: true as const } : {}) });
    else if (type === "volume" && source !== undefined) named(source, target, read_only === true || read_only === "true");
    else refuse(`${svc}: a ${type.slice(0, 20)} mount is not supported: an app's files come from its image; keep data in a named volume`);
  }
  for (const m of volumes) if (!Volume.shape.target.safeParse(m.target).success) refuse(`${svc}: volume target ${m.target.slice(0, 80)} is not a plain absolute path`);
  return { volumes, tmpfs };
}

/** One service, from its declaration in the file at `dir`. */
async function service(name: string, declared: Record<string, unknown>, dir: string, read: (path: string) => Promise<string | undefined>, volumeKeys: Set<string>): Promise<ComposePart & { after: After[]; port?: number }> {
  if (!ServiceName.safeParse(name).success) refuse(`service ${name.slice(0, 40)}: a service name is 1-63 of [A-Za-z0-9_.-]`);
  // edge-<app> names an app to the apps' door; a service name is a host name on the app's network too.
  if (name.startsWith("edge-")) refuse(`${name}: a service name starting with edge- is the platform's`);
  // Legacy refused these before resolving anything: they read files outside what policy checks.
  for (const k of ["extends", "label_file"]) if (declared[k] !== undefined) refuse(`${name}: \`${k}\` is not supported`);
  for (const k of Object.keys(declared)) if (!PORTED.has(k) && !PLATFORM.has(k)) refuse(`${name}: \`${k}\` is not supported`);
  // env_file paths are taken as written (legacy refused interpolated ones), every other value interpolated.
  const files = declared.env_file === undefined ? [] : (Array.isArray(declared.env_file) ? declared.env_file : [declared.env_file]).map((f) => {
    const e = z.union([z.string(), z.object({ path: z.string(), required: z.boolean().optional() }).loose()]).safeParse(f);
    return e.success ? (typeof e.data === "string" ? { path: e.data, required: true } : { path: e.data.path, required: e.data.required !== false }) : refuse(`${name}: env_file is not a path`);
  });
  const svc = z.record(z.string(), z.unknown()).parse(interpolated(declared));

  let build: ComposeBuild | undefined;
  if (typeof svc.build === "string") build = { context: inRepo(dir, svc.build, "build context"), args: {} };
  else if (svc.build !== undefined) {
    const parsed = z.record(z.string(), z.unknown()).safeParse(svc.build);
    if (!parsed.success) refuse(`${name}: build is not a folder or a map`);
    const b = parsed.data ?? {};
    for (const k of Object.keys(b)) if (!BUILD_KEYS.has(k)) refuse(`${name}: build \`${k}\` is not supported`);
    const context = inRepo(dir, String(b.context ?? "."), "build context");
    // The launcher receives the context alone: the Dockerfile must be inside it.
    const dockerfile = b.dockerfile === undefined ? undefined : posix.relative(context, inRepo(context, String(b.dockerfile), "dockerfile"));
    if (dockerfile !== undefined && (dockerfile === "" || dockerfile.startsWith(".."))) refuse(`${name}: the dockerfile must be inside the build context`);
    const target = b.target === undefined ? undefined : String(b.target);
    if (target !== undefined && !TARGET.test(target)) refuse(`${name}: build target ${target.slice(0, 40)} is not a plain stage name`);
    build = { context, ...(dockerfile && dockerfile !== "Dockerfile" ? { dockerfile } : {}), ...(target ? { target } : {}), args: Object.fromEntries(Object.entries(pairs(b.args, "build arg")).filter((e): e is [string, string] => e[1] !== null)) };
  }
  // A service with only an image pulls it (legacy pulled any registry reference), never the platform's or an app's own: a
  // pull would retag it on the host.
  let image: string | undefined;
  if (!build) {
    if (svc.image === undefined) refuse(`${name} has neither a build nor an image`);
    image = String(svc.image);
    if (!IMAGE_REF.test(image)) refuse(`${name}: image ${image.slice(0, 80)} is not an image reference`);
    if (/^(aidenhq|aiden-hq|app-)|^ghcr\.io\/aiden-hq\//.test(imageName(image))) refuse(`${name}: image ${image.slice(0, 80)} is the platform's or an app's own name`);
  }

  const env: Record<string, string> = {};
  for (const f of files) {
    const text = await read(inRepo(dir, f.path, "env_file"));
    if (text === undefined && f.required) refuse(`${name}: env_file ${f.path} is not in the repository`);
    if (text !== undefined) Object.assign(env, envFile(text, `env_file ${f.path}`, env));
  }
  for (const [k, v] of Object.entries(pairs(svc.environment, "environment"))) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  for (const k of Object.keys(env)) if (k.startsWith("AIDENHQ_")) delete env[k];
  const run: Run = { env };
  // Compose reads an interpolated "true" as true.
  const ro = svc.read_only;
  if (ro === true || ro === "true") run.read_only = true;
  else if (ro !== undefined && ro !== false && ro !== "false") refuse(`${name}: read_only is not true or false`);
  const m = mounts(name, svc.volumes, volumeKeys);
  const tmpfs = [...(svc.tmpfs === undefined ? [] : Array.isArray(svc.tmpfs) ? svc.tmpfs : [svc.tmpfs]).map(String), ...m.tmpfs];
  if (tmpfs.length) {
    run.tmpfs = tmpfs.map((t) => {
      const [path = "", opts] = t.split(":");
      if (!/^\/[A-Za-z0-9._/-]{0,200}$/.test(path) || path.split("/").includes("..") || (opts !== undefined && !opts.split(",").every((x) => TMPFS_OPT.test(x)))) refuse(`${name}: tmpfs ${t.slice(0, 80)} is not a plain path with plain options`);
      return opts ? `${path}:${opts}` : path;
    });
  }
  if (m.volumes.length) run.volumes = m.volumes;
  // `null` leaves the image's own, as compose reads it; an empty one clears it.
  if (svc.command !== undefined && svc.command !== null) run.command = argv(svc.command, `${name}'s command`);
  // docker run can't clear an image's CMD: an empty command fails here rather than run the image's own.
  if (run.command?.length === 0) refuse(`${name}: an empty command is not supported: name the command to run`);
  if (svc.entrypoint !== undefined && svc.entrypoint !== null) run.entrypoint = argv(svc.entrypoint, `${name}'s entrypoint`);
  if (svc.user !== undefined) run.user = String(svc.user);
  if (svc.working_dir !== undefined) run.working_dir = String(svc.working_dir);
  const ports = Array.isArray(svc.ports) ? svc.ports : [];
  if (ports.length > 1) refuse("a second published port: an app publishes only its own port");
  const p = ports[0];
  let port: number | undefined;
  if (p !== undefined) {
    const long = z.object({ target: z.unknown() }).loose().safeParse(p);
    const target = long.success ? Number(long.data.target) : Number(String(p).split(":").pop()?.split("/")[0]);
    if (!Number.isInteger(target) || target < 1 || target > 65535) refuse(`${name}: port ${String(typeof p === "object" ? JSON.stringify(p) : p).slice(0, 40)} names no container port`);
    port = target;
  }
  const restart = svc.restart === undefined || svc.restart === null ? undefined : String(svc.restart);
  if (restart !== undefined && !AppService.shape.restart.safeParse(restart).success) refuse(`${name}: restart ${restart.slice(0, 40)} is not no, always, on-failure or unless-stopped`);
  const checked = z.strictObject(Settings).safeParse(run);
  if (!checked.success) refuse(`${name}: ${checked.error.issues[0]?.path.join(".") ?? "a value"}: ${checked.error.issues[0]?.message ?? "not allowed"}`);
  const health = healthcheckOf(name, svc.healthcheck);
  return { name, ...(build ? { build } : {}), ...(image ? { image } : {}), run, ...(restart ? { restart } : {}), ...(health ? { health } : {}), after: afterOf(svc.depends_on, `${name}'s depends_on`), ...(port !== undefined ? { port } : {}) };
}

/**
 * The app's services, from its compose file at `dir` (relative to the repository root). `read` gives an env file's text at
 * the same commit (undefined: no such file). `healthHost`: the host health.url names, which picks the main service of a file
 * that publishes no port.
 */
export async function parseCompose(text: string, dir: string, read: (path: string) => Promise<string | undefined>, o: { healthHost?: string } = {}): Promise<Compose> {
  const raw = z.record(z.string(), z.unknown()).catch({}).parse(parse(text, { merge: true }) ?? {});
  for (const k of ["include", "secrets", "configs"]) if (raw[k] !== undefined) refuse(`top-level \`${k}\` is not supported: use one compose file and the app's secrets`);
  // Compose names a volume <project>_<key> unless told otherwise; a custom name or driver could attach what is not the app's.
  const volumeKeys = new Set<string>();
  for (const [k, v] of Object.entries(z.record(z.string(), z.unknown()).catch({}).parse(raw.volumes ?? {}))) {
    if (!AppVolume.shape.name.safeParse(k).success) refuse(`volume ${k.slice(0, 40)}: a volume name is 1-63 of [A-Za-z0-9_.-]`);
    const spec = z.record(z.string(), z.unknown()).catch({}).parse(v ?? {});
    for (const key of Object.keys(spec)) if (!VOLUME_KEYS.has(key)) refuse(`volume ${k}: \`${key}\` is not supported (an external, named or driver-backed volume is not the app's own)`);
    if (spec.driver !== undefined && spec.driver !== "local") refuse(`volume ${k}: driver ${String(spec.driver).slice(0, 40)} is not supported (an external, named or driver-backed volume is not the app's own)`);
    volumeKeys.add(k);
  }
  // A service with a profile runs only when that profile is asked for, which `docker compose up` (legacy) never did.
  const declared = Object.entries(z.record(z.string(), z.record(z.string(), z.unknown())).catch({}).parse(raw.services ?? {})).filter(([, s]) => !(Array.isArray(s.profiles) && s.profiles.length));
  if (!declared.length) refuse("no service");
  if (declared.length > APP_SERVICES_MAX) refuse(`${declared.length} services: an app runs at most ${APP_SERVICES_MAX} (its network keeps addresses for its page checks)`);
  const all = await Promise.all(declared.map(([name, d]) => service(name, d, dir, read, volumeKeys)));
  const publishing = all.filter((s) => s.port !== undefined);
  if (publishing.length > 1) refuse("a second published port: an app publishes only its own port");
  // The main service: the one publishing the app's port, else the only one, else the one health.url names.
  const main = publishing[0] ?? (all.length === 1 ? all[0] : all.find((s) => s.name === o.healthHost)) ?? refuse("no service publishes the app's port: publish the web service's port (ports: [\"<port>:<port>\"])");
  // depends_on orders the starts, as compose does (the platform's own health checks the app, not the file's healthcheck).
  const byName = new Map(all.map((s) => [s.name, s]));
  for (const s of all) for (const { name: a } of s.after) if (!byName.has(a)) refuse(`${s.name} depends on ${a.slice(0, 40)}, which is not a service the app runs`);
  const order: string[] = [];
  const visit = (n: string, path: string[]) => {
    if (order.includes(n)) return;
    if (path.includes(n)) refuse(`depends_on goes round: ${[...path, n].join(" -> ")}`);
    for (const a of byName.get(n)?.after ?? []) visit(a.name, [...path, n]);
    order.push(n);
  };
  for (const s of all) visit(s.name, []);
  const dependsOnMain = (n: string, seen = new Set<string>()): boolean => !seen.has(n) && (seen.add(n), (byName.get(n)?.after ?? []).some((a) => a.name === main.name || dependsOnMain(a.name, seen)));
  // What later services wait for on each: its finishing well over its being healthy (the main service's health is the platform's).
  const waits = new Map<string, "healthy" | "completed">();
  for (const s of all) for (const a of s.after) if (a.condition !== "started" && waits.get(a.name) !== "completed") waits.set(a.name, a.condition);
  const part = (s: (typeof all)[number]): ComposePart => {
    if (s === main) return { name: s.name, ...(s.build ? { build: s.build } : {}), ...(s.image ? { image: s.image } : {}), run: s.port !== undefined ? { ...s.run, port: s.port } : s.run };
    const wait = waits.get(s.name);
    return { name: s.name, ...(s.build ? { build: s.build } : {}), ...(s.image ? { image: s.image } : {}), run: s.run, ...(s.restart ? { restart: s.restart } : {}), ...(s.health ? { health: s.health } : {}), ...(wait ? { wait } : {}) };
  };
  const others = order.filter((n) => n !== main.name).map((n) => byName.get(n)).filter((s) => s !== undefined).map((s) => ({ ...part(s), ...(dependsOnMain(s.name) ? { late: true as const } : {}) }));
  return { main: part(main), others, ...(waits.has(main.name) ? { mainWait: true as const } : {}) };
}

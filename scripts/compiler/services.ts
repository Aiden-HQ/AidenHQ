// A module's compose services generated from its validated `services:`. Modules ship no compose: a field outside kernel/schemas/services.json is a compile error, so a manifest can't express a bind mount, socket, capability, host namespace, DNS override or another module's network. Every service gets hardened settings, its module's internal network (aidenhq-mod-<module>), its own egress network if declared, its secrets, and if declared the module's data dir and own vault dir.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { scanFile } from "../../modules/ci/template/.github/supply-chain/pins.ts";
import { CONNECTOR_MODULE } from "./upstream.ts";
import { buildsOnServiceBase } from "../service-base.ts";
import { sourceSecret } from "./warehouse.ts";

type Dict = Record<string, unknown>;
/** json-file has no rotation by default; every generated service (and the front door) gets this. */
export const LOG_ROTATION = { driver: "json-file", options: { "max-size": "20m", "max-file": "3" } };

export type Share = { name: string; service: string; port: number; share: { host: string; aud?: string; default_role?: string } };
export type Generated = { services: Record<string, Dict>; networks: Record<string, Dict>; secrets: Record<string, Dict>; roots: Record<string, Dict>; dataDirs: string[]; stateDirs: string[]; stateFiles: { dir: string; file: string }[]; shares: Share[]; localBuilds: LocalBuild[] };

/** A service image built in a build box (config/local-builds.json; kernel/src/local-images.ts builds it from an exact commit): an instance-repo module's from the instance commit the apply lands, or (`from`) a marketplace module's from its pinned commit. `context` is relative to that repository, `hash` its contextHash, `input` the cache key and `tag` the image compose runs. A marketplace module's `hash` is the one its owner saved (instance.yaml `modules: - { inputs }`): any build of exactly that source runs. */
export type LocalBuild = { service: string; module: string; context: string; hash: string; input: string; tag: string; from?: { url: string; sha: string } };
export type LocalBuilds = { builder: string; builds: LocalBuild[] };

/** A build context's content hash as git stores it (path, executable bit, bytes, stable order). Anything but a regular file or directory (symlink, socket) is refused: git archive couldn't reproduce it. */
export function contextHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n), st = lstatSync(p), rel = relative(dir, p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) { const b = readFileSync(p); h.update(`${rel}\0${st.mode & 0o111 ? "755" : "644"}\0${b.length}\0`).update(b); }
      else throw new Error(`${rel} is not a regular file`);
    }
  };
  walk(dir);
  return h.digest("hex");
}

export const localInput = (builder: string, hash: string) => createHash("sha256").update(`${builder}\0${hash}`).digest("hex");
export const localTag = (service: string, input: string) => `aidenhq-local/${service}:${input.slice(0, 16)}`;

/** Fails unless every image a box build's Dockerfile names is one of its stages or pinned by digest (`at` names the build). */
export function dockerfilePins(at: string, context: string, dockerfile: string): void {
  const problems = scanFile(`${context}/Dockerfile`, dockerfile).problems;
  for (const src of unpinnedSources(dockerfile)) problems.push(`${context}/Dockerfile: ${src} is neither one of its stages nor pinned by digest`);
  if (problems.length) fail(`${at}: every image its Dockerfile names must be pinned by digest: ${problems.join("; ")}`);
}

/** A `build:` service's box build: its folder in the module (`.` or `./…`, with a Dockerfile whose images are all pinned by digest), content hash, cache key and tag. `repoDir`: the folder `context` is relative to. */
function boxBuild(module: string, svc: string, build: unknown, root: string, repoDir: string, builder: string): Omit<LocalBuild, "from"> {
  const at = `${module}: services.run.${svc}.build`;
  const b = typeof build === "string" && /^\.(\/[\w./-]+)?$/.test(build) && noDots(build.slice(1)) ? resolve(root, build) : fail(`${at} must be the module's folder or a folder in it (. or ./…)`);
  if (!(b === root || b.startsWith(root + sep)) || !existsSync(join(b, "Dockerfile"))) fail(`${at}: ${String(build)} has no Dockerfile in the module`);
  const context = relative(repoDir, b);
  let hash = "";
  try { hash = contextHash(b); } catch (e) { fail(`${at}: ${context}/${(e as Error).message}`); }
  dockerfilePins(at, context, readFileSync(join(b, "Dockerfile"), "utf8"));
  const key = composeKey(module, svc), input = localInput(builder, hash);
  return { service: key, module, context, hash, input, tag: localTag(key, input) };
}

/** A marketplace module's `build:` service built in a box from its own repository: `at` is its tree's location (repository, folder, commit), `root` that tree checked out. */
export function remoteBuild(module: string, svc: string, build: unknown, root: string, at: { url: string; path: string; sha: string }, builder: string): LocalBuild {
  const b = boxBuild(module, svc, build, root, root, builder);
  return { ...b, context: [at.path, b.context.split(sep).join("/")].filter(Boolean).join("/"), from: { url: at.url, sha: at.sha } };
}

/** What scanFile doesn't see in an instance Dockerfile: an image named through a variable (`FROM ${BASE}`), and a `COPY --from=` or `RUN --mount=…,from=` source that is neither its own stage nor digest-pinned. */
function unpinnedSources(dockerfile: string): string[] {
  const lines = dockerfile.replace(/\\\r?\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const words = (l: string) => l.split(/\s+/);
  const stages = lines.map(words).filter((w) => /^FROM$/i.test(w[0]!) && /^AS$/i.test(w.at(-2) ?? "")).map((w) => w.at(-1)!.toLowerCase());
  const bad: string[] = [];
  for (const w of lines.map(words)) {
    // The instruction's own leading flags (never its command's words); BuildKit reads their names and mount keys case-insensitively.
    const end = w.findIndex((x, i) => i > 0 && !x.startsWith("--"));
    const op = w[0]!.toUpperCase(), flags = w.slice(1, end < 0 ? w.length : end).map((f) => { const i = f.indexOf("="); return i < 0 ? f.toLowerCase() : f.slice(0, i).toLowerCase() + f.slice(i); });
    if (op === "FROM") { const img = w.slice(1).find((x) => !x.startsWith("--")) ?? ""; if (img.includes("$")) bad.push(img); }
    const srcs = op === "COPY" || op === "ADD" ? flags.filter((f) => f.startsWith("--from=")).map((f) => f.slice(7))
      : op === "RUN" ? flags.filter((f) => f.startsWith("--mount=")).flatMap((f) => f.slice(8).split(",").filter((kv) => kv.toLowerCase().startsWith("from=")).map((kv) => kv.slice(5))) : [];
    for (const src of srcs) if (src.includes("$") || !(/^\d+$/.test(src) || stages.includes(src.toLowerCase()) || /@sha256:[0-9a-f]{64}$/.test(src))) bad.push(src);
  }
  return bad;
}

/** What the compiler still lets this module reach of the root stack before its kernel routes exist (closed, shrink-only legacy lists): `links`: root compose services (one network per pair) or networks; `secrets`: root secrets; `hostEnv`: host variables its env may read; `opsNetwork`: the ops shell's network (fixed bridge, subnet, firewall rule), which its services join alone. */
export type Legacy = { links?: string[]; secrets?: string[]; hostEnv?: string[]; opsNetwork?: string };

/** The closed privileged list: each entry a product module uses; host-metrics is read-only host /, /sys and /proc for collectors. */
export const PRIVILEGED = ["speaks-as-owner", "git-credential", "reviewer", "host-metrics"];

const SERVICE_FIELDS = ["connector", "image", "build", "command", "entrypoint", "env", "secrets", "port", "ui_port", "healthcheck", "cpus", "memory", "pids", "user", "read_only", "tmp", "data", "state", "points", "workspaces", "host_mounts", "egress", "links", "join", "on_demand", "when", "share"];
/** The gate's public keys (scripts/identity.ts), which a shared service verifies people's identity with, as apps do. */
const IDENTITY_KEYS_SECRET = "aidenhq_identity_keys";
/** Code host (privileged: [git-credential]): job workspaces (kernel work_dir/tasks) read-only, plus host variables naming the product and instance repos. */
const GIT_CREDENTIAL_HOST_ENV = ["AIDENHQ_PRODUCT_REPO", "AIDENHQ_INSTANCE_REPO"];
const SERVICES_FIELDS = ["run", "data"];
const HEALTH_FIELDS = ["test", "interval", "timeout", "retries", "start_period"];
const USERS: Record<string, string | undefined> = { owner: "${PUID:-1000}:${PGID:-100}", nobody: "65534:65534", image: undefined };
const DNS = ["1.1.1.1", "8.8.8.8"]; // fixed public resolvers: a container keeps the host's from when it started
const DIGEST = /^[a-z0-9][a-z0-9./_-]*(:[\w.-]+)?@sha256:[0-9a-f]{64}$/;
const SIZE = /^\d{1,5}[mg]$/;
const PATH = /^\/[\w.-]+(\/[\w.-]+)*$/;
const SECRET = /^[a-z0-9_]{1,64}$/;

const fail = (msg: string): never => { throw new Error(msg); };
const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown, where: string): string[] => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : fail(`${where} must be a list of strings`));
const noDots = (p: string) => !p.split("/").includes("..");

/** 10.240.0.0/12 in /26s, by the network's name: stable whatever else is enabled. Collisions are checked by the caller. */
export function subnetFor(name: string): string {
  const n = createHash("sha256").update(name).digest().readUInt32BE(0) % 16384;
  return `10.${240 + (n >> 10)}.${(n >> 2) & 255}.${(n & 3) * 64}/26`;
}

/** What compose would expand: `$$` passes (literal $), as does a `$` compose leaves alone (`($|/)`); `${secrets.x}` and the module's host variables only where `env` allows; any other `${…}` or `$NAME` fails. */
function interpolation(value: string, where: string, env?: { host: string[]; secret: (n: string) => void }): string {
  return value.replace(/\$\$|\$\{([^}]*)\}|\$(?=[A-Za-z_{])/g, (m, inner: string | undefined) => {
    if (m === "$$") return m;
    if (env && inner !== undefined) {
      const s = /^secrets\.([a-z0-9_]+)$/.exec(inner);
      if (s) { env.secret(s[1]!); return `/run/secrets/${s[1]}`; }
      const h = /^([A-Z][A-Z0-9_]*)(:-[^$]*)?$/.exec(inner);
      if (h && env.host.includes(h[1]!)) return m;
    }
    return fail(`${where}: ${m} is not allowed (only $$, \${secrets.<name>} and the module's host variables in env)`);
  });
}

/** A module service's compose key: its declared name, prefixed with the module's unless it already is (the old name stays an alias). */
export const composeKey = (module: string, svc: string) => (svc.startsWith(`${module}-`) ? svc : `${module}-${svc}`);

/** An endpoint a module declares (connection url, executor, hook post, sign-in status): `http://<host>:<port>[/<path>]` whose host is one of the module's own services (name or `<module>-<name>` key, whatever its `when:`) or a root service its closed legacy list names; never an IP, localhost or another module's service. */
export function ownEndpoint(name: string, def: Dict, url: unknown, what: string, legacy: string[] = []): string {
  const m = /^http:\/\/([a-z][a-z0-9-]*):(\d{1,5})(\/[\w/.-]*)?$/.exec(typeof url === "string" ? url : "");
  const own = Object.keys(isMap(def.services) && isMap(def.services.run) ? def.services.run : {}).flatMap((svc) => [svc, composeKey(name, svc)]);
  if (!m || m[1] === "localhost" || !(own.includes(m[1]!) || legacy.includes(m[1]!))) fail(`module ${name}: ${what} must be one of ${name}'s own services (http://<service>:<port>/<path>, a service in its services.run), got ${String(url).slice(0, 100)}`);
  return url as string;
}

/** The module's own secrets: what it declares; a root secret only ever through its legacy list. */
export function ownSecrets(def: Dict): string[] {
  const s = isMap(def.secrets) ? def.secrets : {};
  const provided = (Array.isArray(s.provided) ? s.provided : []).map((p) => (isMap(p) ? p.name : p));
  // A connector-served connection (`remote`) is keyed with the connector module's service key, which is not this module's.
  const auth = Object.values(isMap(def.connections) ? def.connections : {}).map((c) => (isMap(c) && c.remote == null ? c.auth : undefined));
  const jobcaps = (Array.isArray(def.jobcaps) ? def.jobcaps : []).map((j) => (isMap(j) ? j.read_secret : undefined));
  const all = [def.generated_secrets, def.optional_secrets, s.generated, provided, auth, jobcaps].flat().filter((x): x is string => typeof x === "string");
  return [...new Set(all)];
}

/**
 * Validates a module's `services:` (and `board_env`, `secrets.state`, `privileged`) and returns its compose contributions: services keyed `<module>-<svc>` (old name stays a network alias), networks, secret files, additions to root services (`roots`) and data dirs to create.
 * Builds: an official module's on the host; an instance module's (ctx.instance) and a marketplace module's (ctx.remote) in a build box, never on the host. ctx.rootServices/rootNetworks/rootSecrets are the root compose's, reached only through ctx.legacy. ctx.writes: source writers (compiler/warehouse.ts), service to schema: each gets its login as WAREHOUSE_PASSWORD_FILE and the warehouse's `sources` network.
 */
export function generateCompose(name: string, def: Dict, ctx: { root: string; instance?: { dir: string; builder: string }; remote?: { url: string; path: string; sha: string; builder: string; inputs: Record<string, string> }; connector?: string; serviceBase?: () => string; rootServices?: string[]; rootNetworks?: string[]; rootSecrets?: string[]; legacy?: Legacy; writes?: Record<string, string>; workDir?: string; settings?: Dict }): Generated {
  const out: Generated = { services: {}, networks: {}, secrets: {}, roots: {}, dataDirs: [], stateDirs: [], stateFiles: [], shares: [], localBuilds: [] };
  const svcs = def.services;
  const where = (f: string) => `${name}: ${f}`;
  const privileged = def.privileged == null ? [] : strings(def.privileged, where("privileged"));
  for (const p of privileged) if (!PRIVILEGED.includes(p)) fail(where(`privileged entry ${p} is not in the closed list (${PRIVILEGED.join(", ")})`));
  const secretsDecl = isMap(def.secrets) ? def.secrets : def.secrets == null ? {} : fail(where("secrets must be a map"));
  for (const k of Object.keys(secretsDecl)) if (!["generated", "provided", "state"].includes(k)) fail(where(`secrets.${k} is not allowed`));
  if (secretsDecl.state != null && typeof secretsDecl.state !== "boolean") fail(where("secrets.state is true or false"));
  const own = new Set(ownSecrets(def));
  const rootSecrets = new Set(ctx.rootSecrets ?? []);
  const lg = ctx.legacy ?? {};
  const legacySecrets = lg.secrets ?? [];
  const secretFile = (s: string, what: string) => {
    if (!SECRET.test(s)) fail(`${what}: ${s} is not a secret name`);
    if (legacySecrets.includes(s)) return void (out.secrets[s] = { file: `\${AIDENHQ_SECRETS_DIR}/${s}` });
    if (!own.has(s) || rootSecrets.has(s)) fail(`${what}: secret ${s} isn't one of ${name}'s own (declare it under secrets, generated_secrets or optional_secrets)`);
    out.secrets[s] = { file: `\${AIDENHQ_SECRETS_DIR}/${s}` };
  };
  // A module whose sign-in or setup flow returns to the board may read its https address (BOARD_LAN_URL): the one redirect besides loopback its sign-in accepts, and where in-app links from chat point.
  const contributed = isMap(def.contributes) ? def.contributes : {};
  const signIns = contributed["board.signins"];
  const setupFlows = contributed["board.setup_flows"];
  const boardAddress = (Array.isArray(signIns) && signIns.length) || (Array.isArray(setupFlows) && setupFlows.length) || (isMap(svcs) && isMap(svcs.run) && Object.values(svcs.run).some((x) => isMap(x) && x.connector === true));
  const gitCredential = privileged.includes("git-credential");
  const host = [...(lg.hostEnv ?? []), ...(boardAddress ? ["BOARD_LAN_URL"] : []), ...(gitCredential ? GIT_CREDENTIAL_HOST_ENV : [])];
  const envOf = (env: unknown, what: string, mounts: string[]) => {
    if (env == null) return {};
    if (!isMap(env)) return fail(`${what} must be a map`);
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) fail(`${what}: ${k} is not a variable name`);
      if (!["string", "number", "boolean"].includes(typeof v)) fail(`${what}.${k} must be a string`);
      o[k] = interpolation(String(v), `${what}.${k}`, { host, secret: (s) => { secretFile(s, `${what}.${k}`); mounts.push(s); } });
    }
    return o;
  };

  if (def.board_env != null) {
    const mounts: string[] = [];
    const environment = envOf(def.board_env, where("board_env"), mounts);
    out.roots.board = { environment, ...(mounts.length ? { secrets: [...new Set(mounts)] } : {}) };
  }
  if (svcs == null) return out;
  const sv: Dict = isMap(svcs) ? svcs : fail(where("services must be a map"));
  for (const k of Object.keys(sv)) if (!SERVICES_FIELDS.includes(k)) fail(where(`services.${k} is not allowed`));
  if (sv.data != null && typeof sv.data !== "boolean") fail(where("services.data is true or false"));
  if (!isMap(sv.run) || !Object.keys(sv.run).length) fail(where("services.run must map each service's name to its declaration"));
  const requires = Array.isArray(def.requires) ? def.requires.map(String) : [];
  const legacy = lg.links ?? [];
  const ops = lg.opsNetwork;
  const own_net = `mod-${name}`;
  const net = (key: string, n: string, internal: boolean) => (out.networks[key] ??= { name: n, ...(internal ? { internal: true } : {}), ipam: { config: [{ subnet: subnetFor(n) }] } });
  if (ops) out.networks[own_net] = { name: ops, external: true };
  else net(own_net, `aidenhq-mod-${name}`, true);

  for (const [svc, raw] of Object.entries(sv.run as Dict)) {
    const at = (f: string) => `${name}: services.run.${svc}.${f}`;
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(svc)) fail(where(`services.run: ${svc} is not a service name (a-z, 0-9, -)`));
    if (!isMap(raw)) fail(at("") + " must be a map");
    const s = raw as Dict;
    for (const f of Object.keys(s)) if (!SERVICE_FIELDS.includes(f)) fail(`${at(f)} is not allowed`);
    // `when: { <setting>: <value> }`: the service runs only while every named setting has that value; `true` means any non-empty value.
    if (s.when != null) {
      if (!isMap(s.when) || !Object.keys(s.when).length || Object.values(s.when).some((v) => typeof v !== "string" && v !== true)) fail(`${at("when")} maps settings to the values the service runs with (or true: set)`);
      if (!Object.entries(s.when as Dict).every(([k, v]) => (v === true ? String(ctx.settings?.[k] ?? "") !== "" : String(ctx.settings?.[k] ?? "") === v))) continue;
    }
    const key = composeKey(name, svc);
    const o: Dict = {};
    if (s.connector != null) {
      // The one shared connector: the product's services/remote-mcp, run only by the core module `connections`.
      if (s.connector !== true || name !== CONNECTOR_MODULE || svc !== "connector" || s.build != null || s.image != null || !ctx.connector) fail(`${at("connector")}: the product's connector, run only as service connector of module ${CONNECTOR_MODULE}`);
      Object.assign(o, { build: ctx.connector, image: "aidenhq/remote-mcp:local" });
    } else if (s.build != null) {
      if (s.image != null) fail(`${at("image")}: a built service names no image (it is aidenhq/${key}:local)`);
      // Code that isn't the product's never builds on the host: a build box builds it from its exact commit (kernel/src/local-images.ts) and compose runs the tag its content names, never pulled; a marketplace module's runs only from the source its owner saved.
      if (ctx.remote || ctx.instance) {
        const b = ctx.remote ? remoteBuild(name, svc, s.build, ctx.root, ctx.remote, ctx.remote.builder) : boxBuild(name, svc, s.build, ctx.root, ctx.instance!.dir, ctx.instance!.builder);
        if (ctx.remote && ctx.remote.inputs[svc] !== b.hash) fail(`${at("build")}: a marketplace module's service runs only the source you saved, and ${ctx.remote.inputs[svc] ? "this one changed since" : "none is saved"}: install ${name}, or update it, from the Library`);
        out.localBuilds.push(b);
        Object.assign(o, { image: b.tag, pull_policy: "never" });
      } else {
        // `.`: the module's own folder (one image built from more than one of its trees).
        const b = typeof s.build === "string" && /^\.(\/[\w./-]+)?$/.test(s.build) && noDots(s.build.slice(1)) ? resolve(ctx.root, s.build) : fail(`${at("build")} must be the module's folder or a folder in it (. or ./…)`);
        if (!(b === ctx.root || b.startsWith(ctx.root + sep)) || !existsSync(join(b, "Dockerfile"))) fail(`${at("build")}: ${s.build} has no Dockerfile in the module`);
        // A service on the shared runtime image builds with its tag as the BASE argument (scripts/service-base.ts).
        if (buildsOnServiceBase(b) && !ctx.serviceBase) fail(`${at("build")}: its Dockerfile builds on the service base image, which this compile has no tag for`);
        Object.assign(o, { build: buildsOnServiceBase(b) ? { context: b, args: { BASE: ctx.serviceBase!() } } : b, image: `aidenhq/${key}:local` });
      }
    } else if (typeof s.image === "string" && DIGEST.test(s.image)) o.image = s.image;
    else fail(`${at("image")} must be pinned by digest (name@sha256:…)`);
    const user = s.user ?? "owner";
    if (typeof user !== "string" || !(user in USERS)) fail(`${at("user")} is owner, nobody or image`);
    if (USERS[user as string]) o.user = USERS[user as string];
    if (s.read_only != null && typeof s.read_only !== "boolean") fail(`${at("read_only")} is true or false`);
    if (s.read_only !== false) o.read_only = true;
    if (s.tmp != null) o.tmpfs = [`/tmp:size=${typeof s.tmp === "string" && SIZE.test(s.tmp) ? s.tmp : fail(`${at("tmp")} is a size (16m)`)}`];
    // init: a node PID 1 never reaps its exited children (git zombies); logging: json-file has no rotation by default.
    Object.assign(o, { init: true, logging: LOG_ROTATION, security_opt: ["no-new-privileges:true"], cap_drop: ["ALL"], restart: s.on_demand === true ? "no" : "unless-stopped" });
    if (s.on_demand != null && typeof s.on_demand !== "boolean") fail(`${at("on_demand")} is true or false`);
    if (s.on_demand === true) o.profiles = [name];
    for (const f of ["entrypoint", "command"]) if (s[f] != null) o[f] = strings(s[f], at(f)).map((v) => interpolation(v, at(f)));
    const mounts: string[] = [];
    const environment = envOf(s.env, at("env"), mounts);
    const schema = ctx.writes?.[svc];
    if (schema) {
      if ("WAREHOUSE_PASSWORD_FILE" in environment) fail(`${at("env")}: WAREHOUSE_PASSWORD_FILE is compile's (the writer of ${schema})`);
      const login = sourceSecret(schema);
      out.secrets[login] = { file: `\${AIDENHQ_SECRETS_DIR}/${login}` };
      environment.WAREHOUSE_PASSWORD_FILE = `/run/secrets/${login}`;
      mounts.push(login);
    }
    if (Object.keys(environment).length) o.environment = environment;
    for (const x of s.secrets == null ? [] : strings(s.secrets, at("secrets"))) { secretFile(x, at("secrets")); mounts.push(x); }
    if (mounts.length) o.secrets = [...new Set(mounts)];
    const volumes: string[] = [];
    for (const d of s.data == null ? [] : strings(s.data, at("data"))) {
      const m = /^([a-z0-9][a-z0-9_-]*):(\/[^:]+?)(:ro)?$/.exec(d);
      if (!m || !PATH.test(m[2]!) || !noDots(m[2]!)) fail(`${at("data")}: ${d} is not <folder>:<container path>[:ro]`);
      if (sv.data !== true) fail(`${at("data")}: declare services.data: true (the module's data dir)`);
      volumes.push(`\${AIDENHQ_DATA_DIR:-./data}/modules/${name}/${m![1]}:${m![2]}${m![3] ?? ""}`);
      out.dataDirs.push(`modules/${name}/${m![1]}`);
    }
    if (s.state != null) {
      // /state (the module's whole vault dir, optionally :ro) or /state/<one file>[:ro] (one file of it, so a service that needs one
      // secret never sees the others: credential scoping, docs/conventions-design.md).
      const m = typeof s.state === "string" ? /^(\/[^:]+?)(:ro)?$/.exec(s.state) : null;
      const p = m && PATH.test(m[1]!) && noDots(m[1]!) && /^\/[\w.-]+(?:\/[\w.-]+)*$/.test(m[1]!) && m[1]!.split("/").length <= 3 ? { path: m[1]!, ro: m[2] ?? "" } : null;
      if (!p) fail(`${at("state")} is a container path (/state or one file under it, /state/<file>), optionally :ro`);
      if (secretsDecl.state !== true) fail(`${at("state")}: declare secrets.state: true (the module's own vault dir)`);
      const one = /^\/state\/([\w.-]+)$/.exec(p!.path);
      if (one) {
        // One file of the vault (a service that needs one secret never sees the others): the module's own secret of that name, which
        // must exist at the host path first (a missing bind source is made as a root-owned dir, and the vault is where the owner writes).
        if (!own.has(one[1]!)) fail(`${at("state")}: ${one[1]} is not one of ${name}'s own secrets`);
        // The exact bind source is made before Compose starts (an empty file: a bind of a missing source fails on the FUSE vault, and on a plain
        // filesystem Docker makes a directory, which the reader then fails on as a file). Written by the service that owns it, e.g. slack-mcp.
        out.stateFiles.push({ dir: `modules/${name}`, file: one[1]! });
        volumes.push(`\${AIDENHQ_SECRETS_DIR}/modules/${name}/${one[1]}:${p!.path}${p!.ro}`);
      } else {
        volumes.push(`\${AIDENHQ_SECRETS_DIR}/modules/${name}:${p!.path}${p!.ro}`);
        out.stateDirs.push(`modules/${name}`);
      }
    }
    const mountAt = (f: string) => (typeof s[f] === "string" && PATH.test(s[f] as string) && noDots(s[f] as string) ? (s[f] as string) : fail(`${at(f)} is a container path (/points.json)`));
    if (s.points != null) {
      if (!isMap(def.points)) fail(`${at("points")}: the module defines no points`);
      volumes.push(`\${AIDENHQ_CONFIG_DIR:-./config}/points/${name}.json:${mountAt("points")}:ro`);
    }
    if (s.workspaces != null) {
      if (!gitCredential) fail(`${at("workspaces")}: needs privileged: [git-credential]`);
      if (!ctx.workDir || !ctx.workDir.startsWith("/") || ctx.workDir.includes(":")) fail(`${at("workspaces")}: the host's work_dir isn't known`);
      volumes.push(`${ctx.workDir}/tasks:${mountAt("workspaces")}:ro`);
    }
    for (const h of s.host_mounts == null ? [] : strings(s.host_mounts, at("host_mounts"))) {
      if (!privileged.includes("host-metrics")) fail(`${at("host_mounts")}: needs privileged: [host-metrics]`);
      if (!/^(\/|\/sys|\/proc):\/[\w.-]+(\/[\w.-]+)*:ro(,rslave)?$/.test(h)) fail(`${at("host_mounts")}: ${h} is not a read-only mount of /, /sys or /proc`);
      volumes.push(h);
    }
    if (volumes.length) o.volumes = volumes;
    if (s.port != null && !(Number.isInteger(s.port) && (s.port as number) > 0 && (s.port as number) < 65536)) fail(`${at("port")} is a port number`);
    if (s.port != null) o.expose = [String(s.port)]; // the hosted Service declares it (scripts/kube-render.ts): a gateway backendRef needs a declared port
    if (s.ui_port != null) {
      if (!(Number.isInteger(s.ui_port) && (s.ui_port as number) >= 1024 && (s.ui_port as number) < 65536) || s.port == null) fail(`${at("ui_port")} is a host port (1024-65535) for its port`);
      o.ports = [`127.0.0.1:${s.ui_port}:${s.port}`];
    }
    // `share: { host, aud?, default_role? }`: people reach the service through the gate at https://<host> as app `<module>`, like a shared app (scripts/edge.ts); host comes from an instance-only setting, empty: the module door (docs/design/app-doors.md). The service gets the gate's public keys at /run/secrets/AIDENHQ_IDENTITY_KEYS and AIDENHQ_APP to verify X-AidenHQ-Identity.
    if (s.share != null) {
      const sh = isMap(s.share) ? s.share : fail(`${at("share")} must be a map`);
      for (const f of Object.keys(sh)) if (!["host", "aud", "default_role"].includes(f)) fail(`${at(`share.${f}`)} is not allowed`);
      if (s.ui_port == null) fail(`${at("share")}: needs a ui_port (the gate proxies to 127.0.0.1:<ui_port>)`);
      if (out.shares.length) fail(`${at("share")}: a module shares one service (its app name is the module's)`);
      out.secrets[IDENTITY_KEYS_SECRET] = { file: "${AIDENHQ_SECRETS_DIR}/identity/keys.json" };
      o.secrets = [...((o.secrets as unknown[]) ?? []), { source: IDENTITY_KEYS_SECRET, target: "AIDENHQ_IDENTITY_KEYS" }];
      o.environment = { ...((o.environment as Dict) ?? {}), AIDENHQ_APP: name };
      out.shares.push({ name, service: key, port: s.ui_port as number, share: { host: String(sh.host ?? ""), ...(sh.aud ? { aud: String(sh.aud) } : {}), ...(sh.default_role ? { default_role: String(sh.default_role) } : {}) } });
    }
    if (s.healthcheck != null) {
      const h = isMap(s.healthcheck) ? s.healthcheck : fail(`${at("healthcheck")} must be a map`);
      for (const f of Object.keys(h)) if (!HEALTH_FIELDS.includes(f)) fail(`${at(`healthcheck.${f}`)} is not allowed`);
      o.healthcheck = { ...h, test: strings(h.test, at("healthcheck.test")).map((v) => interpolation(v, at("healthcheck.test"))) };
    }
    if (s.cpus != null) o.cpus = typeof s.cpus === "number" && s.cpus > 0 && s.cpus <= 64 ? s.cpus : fail(`${at("cpus")} is 0-64`);
    if (s.memory != null) o.mem_limit = typeof s.memory === "string" && SIZE.test(s.memory) ? s.memory : fail(`${at("memory")} is a size (2g)`);
    if (s.pids != null) o.pids_limit = Number.isInteger(s.pids) && (s.pids as number) > 0 ? s.pids : fail(`${at("pids")} is a number`);
    if (s.egress != null && typeof s.egress !== "boolean") fail(`${at("egress")} is true or false`);
    const nets: string[] = [own_net];
    if (s.egress === true && !ops) { net(`${own_net}-egress`, `aidenhq-mod-${name}-egress`, false); nets.push(`${own_net}-egress`); }
    for (const l of s.links == null ? [] : strings(s.links, at("links"))) {
      if (!legacy.includes(l)) fail(`${at("links")}: ${name} may not reach ${l}`);
      if ((ctx.rootNetworks ?? []).includes(l)) nets.push(l);
      else if ((ctx.rootServices ?? []).includes(l)) {
        const k = `${own_net}-${l}`;
        net(k, `aidenhq-mod-${name}-${l}`, true);
        nets.push(k);
        const r = (out.roots[l] ??= {});
        r.networks = [...new Set([...((r.networks as string[]) ?? []), k])];
      } else fail(`${at("links")}: ${l} is neither a root service nor a root network`);
    }
    if (schema) {
      if (!(ctx.rootNetworks ?? []).includes("sources")) fail(`${at("")}: writes ${schema}, but the root stack has no sources network`);
      nets.push("sources");
    }
    for (const j of s.join == null ? [] : strings(s.join, at("join"))) {
      if (!requires.includes(j) || j === name) fail(`${at("join")}: ${name} may join only the network of a module it requires (${j})`);
      nets.push(`mod-${j}`);
    }
    if (s.egress === true || ops) o.dns = DNS;
    o.networks = Object.fromEntries([...new Set(nets)].map((n) => [n, key === svc ? {} : { aliases: [svc] }]));
    // Read by the kernel's resolver (net.ts) and the host's isolation check, which compares the running networks against them.
    const links = [...(s.links == null ? [] : (s.links as string[])), ...(schema ? ["sources"] : [])], joins = s.join == null ? [] : (s.join as string[]);
    o.labels = { "aidenhq.module": name, "aidenhq.service": svc, ...(links.length ? { "aidenhq.links": links.join(",") } : {}), ...(joins.length ? { "aidenhq.join": joins.join(",") } : {}), ...(ops ? { "aidenhq.ops_network": ops } : {}) };
    if (key in out.services) fail(where(`two services are named ${key}`));
    out.services[key] = o;
  }
  return out;
}

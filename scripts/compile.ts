#!/usr/bin/env node
// Compiles modules + the instance (AIDENHQ_INSTANCE_DIR) into the generated config the stack reads (config/*, compose.modules.yaml). `--sizes` prints each crew agent's handbook bytes per section and writes nothing. Staging (`--stage`, AIDENHQ_COMPILE_STAGE=1; apply-config-work.sh) writes the same files to config.next/ and compose.modules.next.yaml and touches nothing else on the host (no secrets, keys, data dirs, accounts).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import type { Obj } from "./modules.ts";
import { compile, composeSecretFiles, ensureMountedSecrets, ensureOptionalSecrets, hostMounts, hostDirs, migrateSettings } from "./modules.ts";
import { computersConfig } from "./computers.ts";
import { checkCompiled, hasFrontDoor } from "./edge.ts";
import { caddyfile, caddyService, publicUrls } from "./front-door.ts";
import { ensureIdentityKeys } from "./identity.ts";
import { report, staticCheck } from "./agent-check.ts";
import { publishHandbooks, sizesReport } from "./handbook.ts";
import { checkDataVersion } from "./compiler/data-version.ts";
import { appliedProduct, FLOOR_FILE, floorRefusal, goodProduct, parseFloor } from "./compiler/checkpoint.ts";
import { scramVerifier, sourceSecret } from "./compiler/warehouse.ts";
import { hostFetch } from "./compiler/sources.ts";
import { readRelease } from "./compiler/release.ts";
import { hostEnv, loadInputs } from "./compiler/inputs.ts";
import { computerPulls, useReleaseImages } from "./release-images.ts";
import { withServiceBase } from "./service-base.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = hostEnv(repo);
const die: (msg: string) => never = (msg) => { console.error(`compile: ${msg}`); process.exit(1); };
const stage = process.argv.includes("--stage") || process.env.AIDENHQ_COMPILE_STAGE === "1";
const cfgOut = join(repo, stage ? "config.next" : "config");
const composeOut = join(repo, stage ? "compose.modules.next.yaml" : "compose.modules.yaml");
// The product's own compose file (compose.modules.yaml goes beside it): its secrets, its services on the base, its release images.
const rootCompose = YAML.parse(readFileSync(join(repo, "compose.yaml"), "utf8")) ?? {};
// Before anything is written: this product never starts on a host older than its checkpoint (it no longer reads that data).
try {
  // Both what last ran well (a failed apply leaves data/applied-product ahead of it) and what the data was last applied with
  // (a restored backup brings back its own): either one older than the checkpoint refuses. A hosted kernel image carries no
  // history to answer with: its platform rolls releases out in order.
  const floor = parseFloor(readFileSync(join(repo, FLOOR_FILE), "utf8"));
  if (floor && existsSync(join(repo, ".git"))) for (const ran of [goodProduct(env("AIDENHQ_STATE_DIR")), appliedProduct(resolve(repo, env("AIDENHQ_DATA_DIR") ?? "data"))]) {
    const why = floorRefusal(floor, ["-C", repo], ran);
    if (why) die(why);
  }
} catch (e) { die((e as Error).message); }
if (stage) { rmSync(cfgOut, { recursive: true, force: true }); mkdirSync(cfgOut, { recursive: true }); }

const instanceDir = env("AIDENHQ_INSTANCE_DIR");
if (!instanceDir || !existsSync(join(instanceDir, "instance.yaml"))) die("set AIDENHQ_INSTANCE_DIR to your instance checkout (see docs/USAGE.md)");
const bundleFile = join(repo, "data", "bundle-state.json");
const inputs = loadInputs(repo, env);
let out!: ReturnType<typeof compile>, computers!: ReturnType<typeof computersConfig> & { pull?: ReturnType<typeof computerPulls> };
// The host apply alone reads every marketplace's listing (browse); every other compile (tests, the kernel's checks) skips the remote reads.
try { out = compile(repo, instanceDir, { ...inputs, browse: true }); computers = computersConfig(out.paperclip, repo, out.computersMax, out.checkComputersMax, Object.keys(out.providers), Boolean(out.kernelModules.check_jobs)); } catch (e) { die((e as Error).message); }
if (!stage) { mkdirSync(dirname(bundleFile), { recursive: true }); writeFileSync(bundleFile, JSON.stringify(out.bundleState)); }
if (process.argv.includes("--sizes")) {
  try { console.log(sizesReport(out.paperclip, { repo, instanceDir, engines: out.engines })); } catch (e) { die((e as Error).message); }
  process.exit(0);
}
if (report("agent-check", staticCheck(out.paperclip))) die("the agent check failed (above); fix the agent");
// Handbooks for a job admitted between the kernel restart and setup's write, named by the Paperclip id the running grants table holds (new agents have none; setup's publish covers them). A staged compile writes nothing.
if (!stage) {
  const liveConfig = resolve(repo, env("AIDENHQ_CONFIG_DIR") || "config");
  const live = (() => { try { return JSON.parse(readFileSync(join(liveConfig, "grants", "grants.json"), "utf8")) as { agents?: Record<string, { key?: string }>; fleet_issues?: string }; } catch { return {}; } })();
  const idOfKey = new Map(Object.entries(live.agents ?? {}).map(([id, g]) => [g.key, id]));
  publishHandbooks(out.paperclip, { configDir: liveConfig, by: (key) => idOfKey.get(key) ?? "", repo, instanceDir, fleetIssues: live.fleet_issues });
}

// Host paths come from the host's .env, never instance.yaml (agents can edit it through apply); modules can't declare a host mount.
const ops = out.compose.services["meetings-ops-mcp"];
if (ops) {
  // The config directory, not its files: a file saved by rename (an editor, setup.sh) would stay the old inode in a single-file bind mount.
  const own = ["${AIDENHQ_CONFIG_DIR:-./config}:/config:ro", "${TRANSCRIPTS_DIR:?set TRANSCRIPTS_DIR in .env}:/sources/transcripts"];
  // A bind source that is missing becomes a directory: an install from before routing.yaml was mounted gets the example's empty rules (scripts/bootstrap.sh does the same).
  const routing = join(resolve(repo, env("AIDENHQ_CONFIG_DIR") || "config"), "routing.yaml");
  if (!stage && !existsSync(routing)) { writeFileSync(routing, readFileSync(join(repo, "config", "routing.example.yaml"))); console.log(`  created ${routing}`); }
  try { ops.volumes = [...(ops.volumes ?? []), ...own, ...hostMounts({ VAULT_DIR: env("VAULT_DIR"), VAULT_FOLDERS: env("VAULT_FOLDERS"), KNOWLEDGE_BASES: env("KNOWLEDGE_BASES") })]; } catch (e) { die((e as Error).message); }
}

// Secrets of channels the owner may not use start as empty files, so compose can start (empty = not configured).
const secretsDir = env("AIDENHQ_SECRETS_DIR");
// An upgrade moves a removed setting's value into its secret (before the empty files below) and names every dropped key.
if (!stage) for (const l of migrateSettings(YAML.parse(readFileSync(join(instanceDir, "instance.yaml"), "utf8"))?.settings, secretsDir, out.secretPatterns)) console.log(`  ${l}`);
if (secretsDir && !stage) ensureOptionalSecrets(secretsDir, out.optionalSecrets, "paperclip_auth_secret");
if (secretsDir && !stage) for (const n of ensureOptionalSecrets(secretsDir, out.generatedSecrets, "paperclip_auth_secret", true)) console.log(`  created secret ${n}`);
// Each source writer's login as a SCRAM verifier, never the password (apps-mcp sets it on the role); no value yet means the role is left as is.
for (const src of (out.points.warehouse?.sources ?? []) as { schema: string; login?: string }[]) {
  const file = secretsDir && join(secretsDir, sourceSecret(src.schema));
  const pw = file && existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (pw) src.login = scramVerifier(pw, src.schema);
}
// App identity keys (docs/design/app-identity.md): before compose, since a missing bind source becomes a directory.
if (secretsDir && !stage) for (const n of ensureIdentityKeys(secretsDir)) console.log(`  created key ${n}`);
// Last: every other mounted secret file must exist before compose; optional and owner-provided ones start empty, a missing auth or signing secret stops here.
if (secretsDir && !stage) {
  const mounts = composeSecretFiles(rootCompose, out.compose);
  const { missing } = ensureMountedSecrets(secretsDir, mounts, [...out.optionalSecrets, ...out.askedSecrets], "paperclip_auth_secret");
  if (missing.length) die(`missing secret files in ${secretsDir}: ${missing.map((m) => `${m.secret} (mounted by ${m.services.join(", ")})`).join("; ")}. Run scripts/bootstrap.sh, or put the secret there.`);
}

// A module's own vault folder (secrets.state) too: the secrets dir is a FUSE mount, so Docker (root) can't create its bind source.
if (secretsDir && !stage) for (const d of new Set(out.stateDirs)) mkdirSync(join(secretsDir, d), { recursive: true, mode: 0o700 });
// A service given one file of a vault (state: /state/<file>) needs that bind source to exist: a missing one is a boom on the FUSE vault
// and a directory on a plain filesystem, and the service reads or writes it as a file. Starts empty (the service that owns it fills it).
if (secretsDir && !stage) for (const f of out.stateFiles) {
  const dir = join(secretsDir, f.dir), file = join(dir, f.file);
  if (!existsSync(file)) { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(file, "", { mode: 0o600 }); console.log(`  created ${f.dir}/${f.file}`); }
}

// The grants table's directory exists before compose mounts it (Docker would create a root-owned one setup can't write).
if (!stage) mkdirSync(join(resolve(repo, env("AIDENHQ_CONFIG_DIR") ?? "config"), "grants"), { recursive: true });
if (!stage) mkdirSync(join(resolve(repo, env("AIDENHQ_CONFIG_DIR") ?? "config"), "faces"), { recursive: true });
// The apps node's state/serve config and the on-server code host's repos: made here, not in apply-config.sh, because the apply that brings this in still runs the old script.
const dataDir = resolve(repo, env("AIDENHQ_DATA_DIR") ?? "data");
if (!stage) for (const d of ["apps-edge/state", "apps-edge/serve", "previews", "codehost", ...out.dataDirs]) mkdirSync(join(dataDir, d), { recursive: true });
// The job workspaces, before compose bind-mounts them into the code host (Docker would make a missing one as root).
if (!stage) mkdirSync(join(hostDirs(repo).work_dir, "tasks"), { recursive: true });
// Code never starts on data newer than it: staged, only checked; for real, each data module's marker is set to its data_version before compose starts it.
try { for (const [m, d] of Object.entries(out.dataModules)) checkDataVersion(m, d.data_version, join(dataDir, "modules", m), !stage); } catch (e) { die((e as Error).message); }
// The security scanner's copy of the compiled app registry (its data dir, read-only there): no module mounts the config dir.
if (!stage && out.compose.services["security-scanner"]) writeFileSync(join(dataDir, "modules/security/registry/apps.yaml"), YAML.stringify(out.apps));

// The public front door (exposure public): Caddy on the host's public IPv4 from .env (setup.sh writes it with the board and admin URLs). Its service must be named `caddy`: ops/vm/setup.sh opens 443 and 8446 only once compose.modules.yaml has it. The mode is the host's, so an instance edit through apply can't move the board's door; a host set up before the line existed has none: no check.
const hostMode = env("AIDENHQ_EXPOSURE");
if (hostMode && hostMode !== out.exposure) die(`settings.exposure is ${out.exposure}, but this host is set up for ${hostMode}: switch with sudo ops/setup.sh --unattended --exposure ${out.exposure}`);
let caddy: string | undefined;
if (out.exposure === "public") {
  const ip = env("AIDENHQ_PUBLIC_IP"), urls = publicUrls(ip);
  const callbacks = ((out.points.board?.signins ?? []) as { named_host?: boolean; callback: string }[]).filter((x) => x.named_host).map((x) => x.callback);
  // Google's setup flow (connect_url /google/connect, not a board.signins entry) is a Web client too: on the sign-in name its
  // callback must reach the board (the name has no upstream), since Google refuses an IP redirect host (app.ts selects that name
  // for a public board). Only while its module is on.
  if (((out.points.board?.setup_flows ?? []) as { module: string; connect_url?: string }[]).some((f) => f.module === "google" && f.connect_url === "/google/connect")) callbacks.push("/google/callback");
  try { caddy = caddyfile(ip, undefined, out.edge?.gate?.doors?.base, hasFrontDoor(out.edge?.gate), callbacks); } catch (e) { die(`exposure public: AIDENHQ_PUBLIC_IP in .env: ${(e as Error).message} (sudo ops/setup.sh sets it)`); }
  if (env("BOARD_LAN_URL") !== urls.board || env("AIDENHQ_ADMIN_URL") !== urls.admin) die(`exposure public: .env needs BOARD_LAN_URL=${urls.board} and AIDENHQ_ADMIN_URL=${urls.admin} (sudo ops/setup.sh sets them)`);
  out.compose.services.caddy = caddyService(caddy);
  if (!stage) mkdirSync(join(dataDir, "caddy"), { recursive: true, mode: 0o700 });
}

const header ="# Generated by scripts/compile.ts from modules/ and the instance. Do not edit; edit the module or instance.yaml.\n";
const dump = (v: unknown) => header + YAML.stringify(v, { lineWidth: 0 });
writeFileSync(join(cfgOut, "paperclip.yaml"), dump(out.paperclip));
writeFileSync(join(cfgOut, "apps.modules.yaml"), dump(out.apps));
// A built service on the shared runtime image builds with its tag as the BASE argument (scripts/service-base.ts), before the release's images replace builds.
out.compose.services = withServiceBase(out.compose.services, rootCompose.services ?? {}, repo);
let images = {};
try { images = readRelease(YAML.parse(readFileSync(join(instanceDir, "instance.yaml"), "utf8")) ?? {}, hostFetch(repo))?.images ?? {}; } catch (e) { die((e as Error).message); }
if (Object.keys(images).length) {
  out.compose = useReleaseImages(out.compose, rootCompose, images);
  computers.pull = computerPulls(computers.images, images);
}
// The apps' tailnet node is the door only in tailscale mode: only there may apps-mcp let token-less callers into an app as anonymous (AIDENHQ_ANONYMOUS); elsewhere every app requires a signed identity. It joins with tailscale_apps_authkey, else signs in once via the board's Apps page; apps-mcp treats it as a door once logged in.
const appsKey = secretsDir && join(secretsDir, "tailscale_apps_authkey");
const appsNode = out.exposure === "tailscale";
const appsKeyed = !!appsKey && existsSync(appsKey) && readFileSync(appsKey, "utf8").trim() !== "";
// Off tailscale mode apps-edge must not run: an inactive profile removes it and the apply removes a leftover container; keyless, the key's secret and variable go (a missing secret file fails compose).
if (!appsNode) out.compose.services["apps-edge"] = { profiles: ["off"] };
else if (!appsKeyed && out.compose.services["apps-edge"]) {
  const edge = out.compose.services["apps-edge"];
  delete edge.environment.TS_AUTHKEY;
  edge.secrets = edge.secrets.filter((s: string) => s !== "tailscale_apps_authkey");
  if (!edge.secrets.length) delete edge.secrets;
  delete out.compose.secrets?.tailscale_apps_authkey;
}
const compose = Object.fromEntries(Object.entries(out.compose).filter(([k, v]) => k === "services" || Object.keys(v).length));
writeFileSync(composeOut, dump(compose));
writeFileSync(join(cfgOut, "modules.json"), JSON.stringify(out.catalog, null, 2) + "\n");
syncFaces(join(cfgOut, "faces"), out.faces);
writeFileSync(join(cfgOut, "computers.json"), JSON.stringify({ ...computers, ...hostDirs(repo) }, null, 2) + "\n");
writeFileSync(join(cfgOut, "security-scope.json"), JSON.stringify(out.securityScope, null, 2) + "\n");
writeFileSync(join(cfgOut, "local-builds.json"), JSON.stringify(out.localBuilds, null, 2) + "\n");
writeFileSync(join(cfgOut, "gateway.json"), JSON.stringify(out.gateway, null, 2) + "\n");
writeFileSync(join(cfgOut, "jobcaps.json"), JSON.stringify(out.jobcaps, null, 2) + "\n");
mkdirSync(join(cfgOut, "kernel"), { recursive: true });
writeFileSync(join(cfgOut, "kernel/connections.json"), JSON.stringify(out.connections, null, 2) + "\n");
writeFileSync(join(cfgOut, "kernel/writes.json"), JSON.stringify(out.writes, null, 2) + "\n");
// Always written ({} when no module checks): the kernel's finish gate refuses every close when it is missing.
writeFileSync(join(cfgOut, "kernel/checks.json"), JSON.stringify(out.checks, null, 2) + "\n");
writeFileSync(join(cfgOut, "kernel/modules.json"), JSON.stringify(out.kernelModules, null, 2) + "\n");
writeFileSync(join(cfgOut, "engines.json"), JSON.stringify(out.engines, null, 2) + "\n");
writeFileSync(join(cfgOut, "providers.json"), JSON.stringify(out.providers, null, 2) + "\n");
writeFileSync(join(cfgOut, "exposure"), `${out.exposure}\n`);
// 8447's predicate for the firewall and tailscale serve; written only on change because the firewall's path unit reruns it on every write.
const door = hasFrontDoor(out.edge?.gate) ? "open\n" : "closed\n";
if (!existsSync(join(cfgOut, "module-door")) || readFileSync(join(cfgOut, "module-door"), "utf8") !== door) writeFileSync(join(cfgOut, "module-door"), door);
writeFileSync(join(cfgOut, "apps-node"), `${appsNode ? "tailnet" : "none"}\n`);
if (caddy) writeFileSync(join(cfgOut, "Caddyfile"), caddy);
else rmSync(join(cfgOut, "Caddyfile"), { force: true });
writeFileSync(join(cfgOut, "module-data.json"), JSON.stringify(out.dataModules, null, 2) + "\n");
mkdirSync(join(cfgOut, "points"), { recursive: true });
for (const [m, p] of Object.entries(out.points)) writeFileSync(join(cfgOut, "points", `${m}.json`), JSON.stringify(p, null, 2) + "\n");
if (out.edge) {
  if (out.edge.cloudflared) try { checkCompiled(out.edge.cloudflared, out.edge.gate, out.exposure); } catch (e) { die((e as Error).message); }
  // The kernel's account map for the gate, rewritten on every account change; starts empty so compose can bind it (a missing source becomes a directory).
  const accounts = join(resolve(repo, env("AIDENHQ_DATA_DIR") ?? "./data"), "gate", "accounts.json");
  if (!stage && existsSync(accounts) && !statSync(accounts).isFile()) die(`${accounts} is not a file (remove it and apply again)`);
  if (!stage && !existsSync(accounts)) {
    mkdirSync(dirname(accounts), { recursive: true, mode: 0o755 });
    writeFileSync(accounts, JSON.stringify({ accounts: [] }) + "\n", { mode: 0o644 });
  }
  // cloudflared's socket directory (the gate and cloudflared mount it), made here so it is the owner's and not root's.
  if (!stage && out.edge.cloudflared) mkdirSync(join(dirname(accounts), "socket"), { recursive: true, mode: 0o700 });
  if (!secretsDir) die("AIDENHQ_SECRETS_DIR is needed with settings.edge (the tunnel credentials and the gate's signing key)");
  const creds = join(secretsDir, "cloudflared_credentials.json");
  if (out.edge.cloudflared && (!existsSync(creds) || !statSync(creds).isFile() || !statSync(creds).size)) die(`settings.edge is set, but ${creds} is missing or empty: put the tunnel's credentials file there (docs/setup.md, Shared access)`);
  writeFileSync(join(cfgOut, "gate.json"), JSON.stringify(out.edge.gate, null, 2) + "\n");
  if (out.edge.cloudflared) writeFileSync(join(cfgOut, "cloudflared.yml"), dump(out.edge.cloudflared));
  else rmSync(join(cfgOut, "cloudflared.yml"), { force: true }); // header-jwt: a front door, no tunnel
} else for (const f of ["gate.json", "cloudflared.yml"]) rmSync(join(cfgOut, f), { force: true });
for (const w of out.warnings) console.log(`  warning: ${w}`);
const on = out.catalog.filter((m) => m.enabled).map((m) => m.name);
console.log(`${stage ? "staged" : "compiled"} ${on.length} modules (${on.join(", ")}): ${Object.keys(out.paperclip.agents).length} agents, ${Object.keys(out.paperclip.routines).length} routines, ${out.apps.apps.length} apps, ${Object.keys(out.compose.services).length} compose services`);

/** config/faces/ holds exactly the shipped face files, synced in place: the board bind-mounts the directory, so it is never removed and recreated. */
function syncFaces(dir: string, faces: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  for (const [name, src] of Object.entries(faces)) {
    const bytes = readFileSync(src);
    if (!existsSync(join(dir, name)) || !readFileSync(join(dir, name)).equals(bytes)) writeFileSync(join(dir, name), bytes);
  }
  for (const f of readdirSync(dir)) if (!Object.hasOwn(faces, f)) unlinkSync(join(dir, f));
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EXTRA } from "./docker.ts";
import { canaryNetwork } from "./appnet.ts";
import { type AppService, type AppVolume, appRunId, containerName, LABEL, PLAN_LOGIN, PRODUCT_OUT_OF_SCOPE, TRIM_MARKER, type LaunchSpec, type Limits } from "./protocol.ts";

// `blankLabels`: labels the image carries that the app container must not (Docker Compose's), set empty. `ip`: an app
// container's own address on its network.
// `imageVolumes`: the paths an app image declares as VOLUME, each kept as an anonymous volume of its service's own. `labels`:
// more of the launcher's own on an app container (its start order, a one-shot's mark).
export type Ctx = { state: string; runtime: string; network: string; boxUrl: string; user: string; now: number; envFile?: string; hosts?: string[]; baseDigest?: string; blankLabels?: string[]; ip?: string; imageVolumes?: string[]; labels?: Record<string, string> };

export const runDir = (state: string, id: string) => join(state, "runs", id);
// One out folder per generation, made fresh by the launcher: a later generation never sees an earlier one's files.
export const outRoot = (state: string, id: string) => join(runDir(state, id), "out");
export const outDir = (state: string, id: string, gen: number) => join(outRoot(state, id), `g${gen}`);
export const inDir = (state: string, id: string) => join(runDir(state, id), "in");
export const loginDir = (state: string) => join(state, "claude-login");
// One package-manager cache for the trusted sessions (bun and npm), a named volume Docker makes on first use: a workspace volume holds no
// download cache of its own (bun's was ~350 MB per task). A different filesystem from the workspace, so installs copy out of it.
export const PKG_CACHE_VOLUME = "aidenhq-pkg-cache";
export const PKG_CACHE = "/aidenhq-cache";

// An app's secrets, one folder per generation, kept while it runs (its restart policy restarts it with them). The run's
// `app` folder is 0700, so only the launcher and the box see them.
export const secretsDir = (state: string, id: string, gen: number) => join(runDir(state, id), "app", `g${gen}`, "secrets");
// An app's own network and volume, named from its run id so every generation shares them (appnet.ts makes the network).
export const appNetwork = (id: string) => `aidenhq-${id}`;
export const appVolume = (id: string) => `aidenhq-${id}-data`;
// A compose volume: a named one is `<run id>_<name>`, the name legacy compose gave it (project `app-<name>`), so an app keeps
// the data legacy left; an anonymous one (the file's, or a VOLUME of the image's) is the service's own at that path, kept
// across generations as compose kept it (the main service's under no name, so naming it changes nothing). No run id holds `_`.
export const composeVolume = (id: string, service: string, v: AppVolume) =>
  v.name !== undefined ? `${id}_${v.name}` : `aidenhq-anon-${id}_${createHash("sha256").update(`${service}\0${v.target}`).digest("hex").slice(0, 16)}`;
// Another service's container: the generation's name and the service's after `_`, which no app name or generation holds.
export const serviceContainer = (id: string, gen: number, service: string) => `${containerName(id, gen)}_${service}`;
// A check's staged images, beside its context (an upload replaces `in/`) and removed with its containers.
export const imagesDir = (state: string, id: string) => join(runDir(state, id), "images");
// A build's base as an OCI layout (`docker save`), beside its context, and the digest of the manifest to build from.
export const baseDir = (state: string, id: string) => join(runDir(state, id), "base");
// That a build's image is in Docker: the launcher's own record, outside every folder a box mounts.
export const loadedMarker = (state: string, id: string, gen: number) => join(runDir(state, id), "loaded", `g${gen}`);

// Checks and builds carry no limits of their own on the wire.
const FIXED: Limits = { memoryMb: 6144, cpus: 2, pids: 1024 };
const BUILD_USER = "1000:1000";
// A job runs as nobody, small: it is one program, never a workspace.
const JOB_USER = "65534:65534";
const JOB_LIMITS: Limits = { memoryMb: 1024, cpus: 1, pids: 512 };
// How long after its deadline a finished or killed job's container and folder are kept (the caller reads its answer first).
export const JOB_KEEP_MS = 10 * 60_000;
const JUDGE = /^[a-z0-9][a-z0-9._-]*$/;
const BUILDER = /@sha256:[0-9a-f]{64}$/;
// No comma: the tag is one `--output` option of buildctl.
const TAG = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_.-]+)?$/;

export class Refused extends Error {}

const limits = (l: Limits) => ["--memory", `${l.memoryMb}m`, "--memory-swap", `${l.memoryMb}m`, "--cpus", String(l.cpus), "--pids-limit", String(l.pids)];

function planLogin(state: string): string {
  const dir = loginDir(state);
  if (!existsSync(join(dir, ".credentials.json"))) throw new Refused("claude_signed_out: Claude isn't signed in on this server");
  return dir;
}

// Secrets go in a 0600 env file the launcher deletes once docker has read it, never on the command line.
// `AIDENHQ_RUN_TOKEN`: the name the computer image's toolkits (`ui-review`'s job tools) read the same token by.
export const sessionSecrets = (token: string): Record<string, string> => ({ AIDENHQ_SANDBOX_TOKEN: token, OPENROUTER_API_KEY: token, AIDENHQ_RUN_TOKEN: token });

// The `docker run` line for one run, ported from legacy dockerRunArgs, jobMounts, checkMounts, buildRunArgs and claudeBoxArgs.
export function runArgs(id: string, gen: number, spec: LaunchSpec, c: Ctx): string[] {
  const out = outDir(c.state, id, gen), inn = inDir(c.state, id), resolv = `${join(c.state, "resolv.conf")}:/etc/resolv.conf:ro`;
  const labels = (extra: Record<string, string> = {}) =>
    Object.entries({ [LABEL.sandbox]: id, [LABEL.gen]: String(gen), [LABEL.kind]: spec.kind, ...extra }).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const head = (l: Limits, o: { user?: string | null; network?: string; shm?: boolean; hardened?: boolean; extra?: Record<string, string> } = {}) => [
    "run", "-d", "--name", containerName(id, gen), `--runtime=${c.runtime}`, "--init", "--network", o.network ?? c.network, ...limits(l),
    ...(o.shm === false ? [] : ["--shm-size", "1g"]),
    ...(o.hardened === false ? [] : ["--security-opt", "no-new-privileges"]),
    ...(o.user === null ? [] : ["--user", o.user ?? c.user]), ...labels(o.extra),
  ];
  const v = (...m: string[]) => m.flatMap((x) => ["-v", x]);

  if (spec.kind === "session") {
    // A session the kernel marks `ownCache` (the owner's login, or untrusted code) neither reads nor writes what other boxes share.
    const shared = !spec.ownCache;
    const env = {
      AIDENHQ_GATEWAY_URL: c.boxUrl, OPENROUTER_BASE_URL: `${c.boxUrl}/api/v1`, HOME: "/workspace/.aidenhq/home", GIT_TERMINAL_PROMPT: "0",
      ...(shared ? { BUN_INSTALL_CACHE_DIR: `${PKG_CACHE}/bun`, npm_config_cache: `${PKG_CACHE}/npm` } : {}),
    };
    // A session on the owner's Claude plan gets the claude box's login folder, read-write: the unmodified CLI refreshes the
    // login by replacing the file in place (rotating its refresh token), which a read-only or single-file mount would break,
    // signing the claude box out (legacy claudeLoginMount). Only such a session or agent run; never before a sign-in (Docker would
    // make the folder as root). [R:core.box-no-credentials]
    const plan = spec.sessionJson.plan ? [`${planLogin(c.state)}:${PLAN_LOGIN}`] : [];
    return [
      ...head(spec.limits), ...(c.envFile ? ["--env-file", c.envFile] : []), ...Object.entries(env).flatMap(([k, x]) => ["-e", `${k}=${x}`]), "-w", "/workspace",
      ...v(resolv, `${out}:/aidenhq-out`, `${inn}:/aidenhq-in:ro`, ...(spec.volume ? [`${spec.volume}:/workspace`] : []), ...(shared ? [`${PKG_CACHE_VOLUME}:${PKG_CACHE}`] : []), ...plan),
      spec.image,
    ];
  }

  if (spec.kind === "check") {
    if (spec.judge !== undefined && !JUDGE.test(spec.judge)) throw new Refused(`judge "${spec.judge}" is not a folder name`);
    if (spec.judge === "ws") throw new Refused("judge ws is the workspace");
    const [cmd, ...rest] = spec.command;
    // The recipe's spec and result files (legacy checkEnv); a model check's token is in the env file, never on the command line.
    const env = { HOME: "/aidenhq-out/home", AIDENHQ_SPEC: "/aidenhq-out/spec.json", AIDENHQ_RESULT: "/aidenhq-out/result.json", ...(spec.token ? { OPENROUTER_BASE_URL: `${c.boxUrl}/api/v1` } : {}) };
    return [
      ...head(FIXED, { extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs) } }), ...(spec.token && c.envFile ? ["--env-file", c.envFile] : []),
      ...Object.entries(env).flatMap(([k, x]) => ["-e", `${k}=${x}`]), "-w", spec.cwd ? `/workspace/${spec.cwd}` : "/workspace",
      ...(spec.repo ? ["-e", `AIDENHQ_REPO=${spec.repo}`] : []), ...(spec.head ? ["-e", `AIDENHQ_HEAD=${spec.head}`] : []),
      ...(spec.images && spec.productRepo && !spec.scanProduct ? ["-e", `AIDENHQ_REPO_OUT_OF_SCOPE=${PRODUCT_OUT_OF_SCOPE}`] : []),
      ...v(resolv, `${join(inn, "ws")}:/workspace${spec.readOnly ? ":ro" : ""}`, `${out}:/aidenhq-out`, ...(spec.judge ? [`${join(inn, spec.judge)}:/aidenhq-judge:ro`] : []),
        ...(spec.images ? [`${imagesDir(c.state, id)}:/aidenhq-images:ro`] : [])),
      "--entrypoint", cmd ?? "", spec.image, ...rest,
    ];
  }

  if (spec.kind === "build") {
    if (!BUILDER.test(spec.builder)) throw new Refused("builder must be an image pinned by digest");
    if (!TAG.test(spec.tag)) throw new Refused(`tag "${spec.tag}" is not an image tag`);
    // Rootless BuildKit needs SETUID/SETGID for newuidmap, so no-new-privileges stays off; no shm, socket or secret.
    return [
      ...head(FIXED, { user: BUILD_USER, shm: false, hardened: false, extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs), [EXTRA.tag]: spec.tag } }),
      "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID",
      // Under runc (development and CI; installs run gVisor) rootless BuildKit needs its own user namespace, which Docker's
      // default seccomp and AppArmor profiles refuse, and a /proc of its own, which masked paths refuse.
      ...(c.runtime === "runc" ? ["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined", "--security-opt", "systempaths=unconfined"] : []),
      ...v(resolv, `${inn}:/ctx:ro`, `${out}:/out`, ...(spec.base ? [`${baseDir(c.state, id)}:/base:ro`] : [])),
      "--entrypoint", "buildctl-daemonless.sh", spec.builder,
      "build", "--frontend", "dockerfile.v0", "--local", "context=/ctx", "--local", "dockerfile=/ctx",
      ...(spec.base && c.baseDigest ? ["--oci-layout", "base=/base", "--opt", `context:base=oci-layout://base@${c.baseDigest}`] : []),
      "--output", `type=docker,name=${spec.tag},dest=/out/image.tar`, "--metadata-file", "/out/meta.json",
    ];
  }

  if (spec.kind === "app") {
    // An untrusted app runs under gVisor or not at all (legacy `runtime: runsc` for `untrusted`).
    if (spec.untrusted && c.runtime !== "runsc") throw new Refused("this app is untrusted: it runs only under gVisor (runsc), which this server lacks; install gVisor (see the install guide)");
    const main = { name: spec.service ?? "", image: spec.image, env: spec.env, readOnly: spec.readOnly, tmpfs: spec.tmpfs, command: spec.command, entrypoint: spec.entrypoint, user: spec.user, workdir: spec.workdir, volumes: spec.volumes };
    const extra = {
      [EXTRA.port]: String(spec.port), [EXTRA.health]: spec.health,
      ...(spec.healthPort !== undefined ? { [EXTRA.healthPort]: String(spec.healthPort) } : {}), ...(spec.healthService ? { [EXTRA.healthService]: spec.healthService } : {}),
      ...(spec.services?.length ? { [EXTRA.services]: [spec.service ?? "", ...spec.services.map((x) => x.name)].join(",") } : {}),
    };
    return appArgs(head(spec.limits, { user: null, network: appNetwork(id), shm: false, extra }), { id, gen, spec, isMain: true }, main, c);
  }

  if (spec.kind === "job") {
    // Nothing of the host but its input (read-only) and its out folder: no secret, socket or workspace; a read-only root
    // with a small /tmp; no capability, as nobody. A canary's job runs on its own internal network, where `hosts` names the
    // gate, with a resolver that answers nothing: no name it looks up ever leaves the box.
    const [cmd, ...rest] = spec.command;
    const canary = spec.network !== "boxes" && "canary" in spec.network;
    const network = spec.network === "boxes" ? c.network : "canary" in spec.network ? canaryNetwork(id) : appNetwork(appRunId(spec.network.app));
    return [
      ...head(JOB_LIMITS, { user: JOB_USER, network, extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs) } }),
      ...(c.ip ? ["--ip", c.ip] : []),
      "--cap-drop", "ALL", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m", "-e", "HOME=/tmp", "-w", "/tmp",
      ...(canary ? (c.hosts ?? []).flatMap((h) => ["--add-host", h]) : []),
      ...v(canary ? `${join(c.state, "resolv-none.conf")}:/etc/resolv.conf:ro` : resolv, `${inn}:/aidenhq-in:ro`, `${out}:/aidenhq-out`),
      "--entrypoint", cmd ?? "", spec.image, ...rest,
    ];
  }

  // A runner is made with `docker create` and its start file copied in before it starts (runner.ts), never `docker run`.
  if (spec.kind === "runner") throw new Refused("a runner is started by startRunner");

  // claude: the one kind that holds the owner's login, a standing box the kernel's adapter runs `claude` in.
  return [
    ...head(spec.limits), "-e", "HOME=/claude", "-e", "CLAUDE_CONFIG_DIR=/claude", "-w", "/tmp",
    ...v(resolv, `${loginDir(c.state)}:/claude`), spec.image, "sleep", "infinity",
  ];
}

type One = Pick<AppService, "name" | "image" | "env" | "restart"> & { readOnly?: true | undefined; tmpfs?: string[] | undefined; command?: string[] | undefined; entrypoint?: string[] | undefined; user?: string | undefined; workdir?: string | undefined; volumes?: AppVolume[] | undefined };
type AppSpecOf = Extract<LaunchSpec, { kind: "app" }>;

// One service's container of an app: the image's own user, no capability but the ones the app declares, its own network
// and nothing else of the host but its secrets and volumes. The network's members (the gate, Postgres) and the app's own
// services are named by `hosts`.
function appArgs(head: string[], at: { id: string; gen: number; spec: AppSpecOf; isMain: boolean }, one: One, c: Ctx): string[] {
  const { id, gen, spec, isMain } = at;
  const resolv = `${join(c.state, "resolv.conf")}:/etc/resolv.conf:ro`;
  const key = isMain ? "" : one.name;
  const declared = one.volumes ?? [];
  // A stateful app's /data is its platform volume, unless its compose file mounts a volume there itself (legacy's data).
  const data = isMain && spec.stateful && !declared.some((v) => v.target === "/data");
  // The file's own mounts (a volume or a tmpfs) at an image VOLUME's path win over it.
  const tmpfs = (one.tmpfs ?? []).map((t) => t.split(":")[0]);
  const mounts = [...declared, ...(c.imageVolumes ?? []).filter((t) => !declared.some((v) => v.target === t) && !tmpfs.includes(t) && !(data && t === "/data")).map((target) => ({ target }))];
  const h = isMain ? undefined : spec.services?.find((x) => x.name === one.name)?.health;
  return [
    ...head, "--restart", isMain ? "unless-stopped" : (one.restart ?? "no"), "--cap-drop", "ALL",
    ...(spec.caps ?? []).flatMap((cap) => ["--cap-add", cap]),
    // The local driver rotates by default, so an app that runs for months never fills the disk with its logs.
    "--log-driver", "local",
    ...(c.ip ? ["--ip", c.ip] : []),
    ...(c.hosts ?? []).flatMap((x) => ["--add-host", x]),
    ...(c.blankLabels ?? []).flatMap((k) => ["--label", `${k}=`]),
    ...Object.entries(c.labels ?? {}).flatMap(([k, x]) => ["--label", `${k}=${x}`]),
    ...Object.entries(one.env).flatMap(([k, x]) => ["-e", `${k}=${x}`]),
    // Another service's own healthcheck (the main service's health is the platform's probe).
    ...(h ? (h.cmd === null ? ["--no-healthcheck"] : [...(h.cmd ? ["--health-cmd", h.cmd] : []), ...(h.interval ? ["--health-interval", h.interval] : []), ...(h.timeout ? ["--health-timeout", h.timeout] : []), ...(h.retries !== undefined ? ["--health-retries", String(h.retries)] : []), ...(h.startPeriod ? ["--health-start-period", h.startPeriod] : [])]) : []),
    "-v", resolv, "-v", `${secretsDir(c.state, id, gen)}:/run/secrets:ro`, ...(data ? ["-v", `${appVolume(id)}:/data`] : []),
    ...mounts.flatMap((v) => ["-v", `${composeVolume(id, key, v)}:${v.target}${"readOnly" in v && v.readOnly ? ":ro" : ""}`]),
    ...(one.readOnly ? ["--read-only"] : []), ...(one.tmpfs ?? []).flatMap((t) => ["--tmpfs", t]),
    ...(one.user ? ["--user", one.user] : []), ...(one.workdir ? ["-w", one.workdir] : []),
    // docker run takes one entrypoint word; the rest go before the command (Compose's own mapping).
    ...(one.entrypoint ? ["--entrypoint", one.entrypoint[0] ?? ""] : []),
    one.image,
    ...(one.entrypoint ?? []).slice(1), ...(one.command ?? []),
  ];
}

/** The `docker run` line of one of an app's other services, in its generation (labelled with its service's name). */
export function serviceArgs(id: string, gen: number, spec: AppSpecOf & { one: AppService }, c: Ctx): string[] {
  const svc = spec.one;
  if (spec.untrusted && c.runtime !== "runsc") throw new Refused("this app is untrusted: it runs only under gVisor (runsc), which this server lacks; install gVisor (see the install guide)");
  const labels = Object.entries({ [LABEL.sandbox]: id, [LABEL.gen]: String(gen), [LABEL.kind]: "app", [EXTRA.service]: svc.name }).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const head = ["run", "-d", "--name", serviceContainer(id, gen, svc.name), `--runtime=${c.runtime}`, "--init", "--network", appNetwork(id), ...limits(spec.limits), "--security-opt", "no-new-privileges", ...labels];
  return appArgs(head, { id, gen, spec, isMain: false }, svc, c);
}

// What a closed task's workspace volume drops (launcher api.ts): in each repo clone only git-ignored directories (found by name, checked with git check-ignore) of these unmistakably regenerable names (a dist or build folder may hold what an agent wrote) (never
// a tracked file or an ignored file the agent may have written, such as .env), and the home's package caches. A marker tells the
// next run on the volume (runner agent.ts) that dependencies must be installed again.
const REGENERABLE = ["node_modules", ".next", ".nuxt", ".turbo", ".cache", "coverage", "target"];
export const TRIM_SCRIPT = [
  "set -e",
  // check-ignore, never `git clean` with a pathspec: a glob that matches nothing there still cleans every ignored path.
  `for d in /workspace/*/; do [ -e "$d.git" ] || continue; find "$d" -name .git -prune -o -type d \\( ${REGENERABLE.map((n) => `-name '${n}'`).join(" -o ")} \\) -print -prune | while IFS= read -r x; do if git -c safe.directory='*' -C "$d" check-ignore -q "$x"; then rm -rf "$x"; fi; done; done`,
  "rm -rf /workspace/.aidenhq/home/.bun/install/cache /workspace/.aidenhq/home/.npm /workspace/.aidenhq/home/.cache",
  `mkdir -p /workspace/.aidenhq && : > /workspace/${TRIM_MARKER}`,
].join("\n");

// The cache's size cap (launcher api.ts): everything in it goes when it holds more than `max` bytes.
export const capScript = (max: number) => `[ "$(du -sk ${PKG_CACHE} | cut -f1)" -le ${Math.floor(max / 1024)} ] || find ${PKG_CACHE} -mindepth 1 -delete`;

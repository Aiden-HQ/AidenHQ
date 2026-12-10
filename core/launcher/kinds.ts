import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dockerArgs, EXTRA } from "./docker.ts";
import type { Bind, LaunchInputs, NamedVolume } from "./runtime.ts";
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

function planLogin(state: string): string {
  const dir = loginDir(state);
  if (!existsSync(join(dir, ".credentials.json"))) throw new Refused("claude_signed_out: Claude isn't signed in on this server");
  return dir;
}

// Secrets go in a 0600 env file the launcher deletes once the runtime has read it, never on the command line.
// `AIDENHQ_RUN_TOKEN`: the name the computer image's toolkits (`ui-review`'s job tools) read the same token by.
export const sessionSecrets = (token: string): Record<string, string> => ({ AIDENHQ_SANDBOX_TOKEN: token, OPENROUTER_API_KEY: token, AIDENHQ_RUN_TOKEN: token });

const bind = (source: string, target: string, readOnly = false): Bind => ({ source, target, readOnly });
const named = (name: string, target: string, readOnly = false): NamedVolume => ({ name, target, readOnly });

/** The box for one run, ported from legacy dockerRunArgs, jobMounts, checkMounts, buildRunArgs and claudeBoxArgs. */
export function launchInputs(id: string, gen: number, spec: LaunchSpec, c: Ctx): LaunchInputs {
  const out = outDir(c.state, id, gen), inn = inDir(c.state, id), resolv = bind(join(c.state, "resolv.conf"), "/etc/resolv.conf", true);
  // Every box: `--init`, the run's labels, no new privileges unless `hardened` is false.
  const box = (l: Limits, o: { user?: string | null; network?: string; shm?: boolean; hardened?: boolean; extra?: Record<string, string> } = {}): LaunchInputs => ({
    name: containerName(id, gen), image: "", env: {}, binds: [], volumes: [], tmpfs: [], network: o.network ?? c.network, hosts: [],
    labels: { [LABEL.sandbox]: id, [LABEL.gen]: String(gen), [LABEL.kind]: spec.kind, ...o.extra },
    user: o.user === undefined ? c.user : o.user, readOnly: false, command: [], entrypoint: null,
    resources: { ...l, shm: o.shm !== false }, runtimeClass: c.runtime, securityOpts: o.hardened === false ? [] : ["no-new-privileges"], capDrop: [], capAdd: [],
  });

  if (spec.kind === "session") {
    // A session the kernel marks `ownCache` (the owner's login, or untrusted code) neither reads nor writes what other boxes share.
    const shared = !spec.ownCache;
    // A session on the owner's Claude plan gets the claude box's login folder, read-write: the unmodified CLI refreshes the
    // login by replacing the file in place (rotating its refresh token), which a read-only or single-file mount would break,
    // signing the claude box out (legacy claudeLoginMount). Only such a session or agent run; never before a sign-in (Docker would
    // make the folder as root). [R:core.box-no-credentials]
    const plan = spec.sessionJson.plan ? [bind(planLogin(c.state), PLAN_LOGIN)] : [];
    return {
      ...box(spec.limits), image: spec.image, ...(c.envFile ? { envFile: c.envFile } : {}), workdir: "/workspace",
      env: {
        AIDENHQ_GATEWAY_URL: c.boxUrl, OPENROUTER_BASE_URL: `${c.boxUrl}/api/v1`, HOME: "/workspace/.aidenhq/home", GIT_TERMINAL_PROMPT: "0",
        ...(shared ? { BUN_INSTALL_CACHE_DIR: `${PKG_CACHE}/bun`, npm_config_cache: `${PKG_CACHE}/npm` } : {}),
      },
      binds: [resolv, bind(out, "/aidenhq-out"), bind(inn, "/aidenhq-in", true), ...plan],
      volumes: [...(spec.volume ? [named(spec.volume, "/workspace")] : []), ...(shared ? [named(PKG_CACHE_VOLUME, PKG_CACHE)] : [])],
    };
  }

  if (spec.kind === "check") {
    if (spec.judge !== undefined && !JUDGE.test(spec.judge)) throw new Refused(`judge "${spec.judge}" is not a folder name`);
    if (spec.judge === "ws") throw new Refused("judge ws is the workspace");
    const [cmd, ...rest] = spec.command;
    // The recipe's spec and result files (legacy checkEnv); a model check's token is in the env file, never on the command line.
    return {
      ...box(FIXED, { extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs) } }), image: spec.image, ...(spec.token && c.envFile ? { envFile: c.envFile } : {}),
      env: {
        HOME: "/aidenhq-out/home", AIDENHQ_SPEC: "/aidenhq-out/spec.json", AIDENHQ_RESULT: "/aidenhq-out/result.json", ...(spec.token ? { OPENROUTER_BASE_URL: `${c.boxUrl}/api/v1` } : {}),
        ...(spec.repo ? { AIDENHQ_REPO: spec.repo } : {}), ...(spec.head ? { AIDENHQ_HEAD: spec.head } : {}),
        ...(spec.images && spec.productRepo && !spec.scanProduct ? { AIDENHQ_REPO_OUT_OF_SCOPE: PRODUCT_OUT_OF_SCOPE } : {}),
      },
      workdir: spec.cwd ? `/workspace/${spec.cwd}` : "/workspace",
      binds: [resolv, bind(join(inn, "ws"), "/workspace", spec.readOnly), bind(out, "/aidenhq-out"), ...(spec.judge ? [bind(join(inn, spec.judge), "/aidenhq-judge", true)] : []),
        ...(spec.images ? [bind(imagesDir(c.state, id), "/aidenhq-images", true)] : [])],
      entrypoint: [cmd ?? ""], command: rest,
    };
  }

  if (spec.kind === "build") {
    if (!BUILDER.test(spec.builder)) throw new Refused("builder must be an image pinned by digest");
    if (!TAG.test(spec.tag)) throw new Refused(`tag "${spec.tag}" is not an image tag`);
    // Rootless BuildKit needs SETUID/SETGID for newuidmap, so no-new-privileges stays off; no shm, socket or secret.
    const b = box(FIXED, { user: BUILD_USER, shm: false, hardened: false, extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs), [EXTRA.tag]: spec.tag } });
    return {
      ...b, image: spec.builder, capDrop: ["ALL"], capAdd: ["SETUID", "SETGID"],
      // Under runc (development and CI; installs run gVisor) rootless BuildKit needs its own user namespace, which Docker's
      // default seccomp and AppArmor profiles refuse, and a /proc of its own, which masked paths refuse.
      securityOpts: c.runtime === "runc" ? ["seccomp=unconfined", "apparmor=unconfined", "systempaths=unconfined"] : [],
      binds: [resolv, bind(inn, "/ctx", true), bind(out, "/out"), ...(spec.base ? [bind(baseDir(c.state, id), "/base", true)] : [])],
      entrypoint: ["buildctl-daemonless.sh"],
      command: [
        "build", "--frontend", "dockerfile.v0", "--local", "context=/ctx", "--local", "dockerfile=/ctx",
        ...(spec.base && c.baseDigest ? ["--oci-layout", "base=/base", "--opt", `context:base=oci-layout://base@${c.baseDigest}`] : []),
        "--output", `type=docker,name=${spec.tag},dest=/out/image.tar`, "--metadata-file", "/out/meta.json",
      ],
    };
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
    return appInputs(box(spec.limits, { user: null, network: appNetwork(id), shm: false, extra }), { id, gen, spec, isMain: true }, main, c);
  }

  if (spec.kind === "job") {
    // Nothing of the host but its input (read-only) and its out folder: no secret, socket or workspace; a read-only root
    // with a small /tmp; no capability, as nobody. A canary's job runs on its own internal network, where `hosts` names the
    // gate, with a resolver that answers nothing: no name it looks up ever leaves the box.
    const [cmd, ...rest] = spec.command;
    const canary = spec.network !== "boxes" && "canary" in spec.network;
    const network = spec.network === "boxes" ? c.network : "canary" in spec.network ? canaryNetwork(id) : appNetwork(appRunId(spec.network.app));
    return {
      ...box(JOB_LIMITS, { user: JOB_USER, network, extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs) } }), image: spec.image,
      ...(c.ip ? { ip: c.ip } : {}), capDrop: ["ALL"], readOnly: true, tmpfs: ["/tmp:rw,nosuid,nodev,size=512m"], env: { HOME: "/tmp" }, workdir: "/tmp",
      hosts: canary ? (c.hosts ?? []) : [],
      binds: [canary ? bind(join(c.state, "resolv-none.conf"), "/etc/resolv.conf", true) : resolv, bind(inn, "/aidenhq-in", true), bind(out, "/aidenhq-out")],
      entrypoint: [cmd ?? ""], command: rest,
    };
  }

  // A runner is made with `docker create` and its start file copied in before it starts (runner.ts), never `docker run`.
  if (spec.kind === "runner") throw new Refused("a runner is started by startRunner");

  // claude: the one kind that holds the owner's login, a standing box the kernel's adapter runs `claude` in.
  return {
    ...box(spec.limits), image: spec.image, env: { HOME: "/claude", CLAUDE_CONFIG_DIR: "/claude" }, workdir: "/tmp",
    binds: [resolv, bind(loginDir(c.state), "/claude")], command: ["sleep", "infinity"],
  };
}

/** The `docker run` line of one run (`launchInputs` as Docker starts it). */
export const runArgs = (id: string, gen: number, spec: LaunchSpec, c: Ctx): string[] => dockerArgs(launchInputs(id, gen, spec, c));

type One = Pick<AppService, "name" | "image" | "env" | "restart"> & { readOnly?: true | undefined; tmpfs?: string[] | undefined; command?: string[] | undefined; entrypoint?: string[] | undefined; user?: string | undefined; workdir?: string | undefined; volumes?: AppVolume[] | undefined };
type AppSpecOf = Extract<LaunchSpec, { kind: "app" }>;

// One service's box of an app: the image's own user, no capability but the ones the app declares, its own network
// and nothing else of the host but its secrets and volumes. The network's members (the gate, Postgres) and the app's own
// services are named by `hosts`.
function appInputs(base: LaunchInputs, at: { id: string; gen: number; spec: AppSpecOf; isMain: boolean }, one: One, c: Ctx): LaunchInputs {
  const { id, gen, spec, isMain } = at;
  const key = isMain ? "" : one.name;
  const declared = one.volumes ?? [];
  // A stateful app's /data is its platform volume, unless its compose file mounts a volume there itself (legacy's data).
  const data = isMain && spec.stateful && !declared.some((v) => v.target === "/data");
  // The file's own mounts (a volume or a tmpfs) at an image VOLUME's path win over it.
  const tmpfs = (one.tmpfs ?? []).map((t) => t.split(":")[0]);
  const mounts = [...declared, ...(c.imageVolumes ?? []).filter((t) => !declared.some((v) => v.target === t) && !tmpfs.includes(t) && !(data && t === "/data")).map((target) => ({ target }))];
  const h = isMain ? undefined : spec.services?.find((x) => x.name === one.name)?.health;
  return {
    ...base, image: one.image, restart: isMain ? "unless-stopped" : (one.restart ?? "no"), capDrop: ["ALL"], capAdd: spec.caps ?? [],
    // The local driver rotates by default, so an app that runs for months never fills the disk with its logs.
    logDriver: "local",
    ...(c.ip ? { ip: c.ip } : {}), hosts: c.hosts ?? [],
    labels: { ...base.labels, ...Object.fromEntries((c.blankLabels ?? []).map((k) => [k, ""])), ...c.labels },
    env: one.env,
    // Another service's own healthcheck (the main service's health is the platform's probe).
    ...(h ? { health: h } : {}),
    binds: [bind(join(c.state, "resolv.conf"), "/etc/resolv.conf", true), bind(secretsDir(c.state, id, gen), "/run/secrets", true)],
    volumes: [...(data ? [named(appVolume(id), "/data")] : []), ...mounts.map((v) => named(composeVolume(id, key, v), v.target, "readOnly" in v && v.readOnly === true))],
    readOnly: one.readOnly === true, tmpfs: one.tmpfs ?? [], user: one.user ?? null, ...(one.workdir ? { workdir: one.workdir } : {}),
    entrypoint: one.entrypoint ?? null, command: one.command ?? [],
  };
}

/** The box of one of an app's other services, in its generation (labelled with its service's name). */
export function serviceInputs(id: string, gen: number, spec: AppSpecOf & { one: AppService }, c: Ctx): LaunchInputs {
  const svc = spec.one;
  if (spec.untrusted && c.runtime !== "runsc") throw new Refused("this app is untrusted: it runs only under gVisor (runsc), which this server lacks; install gVisor (see the install guide)");
  const base: LaunchInputs = {
    name: serviceContainer(id, gen, svc.name), image: "", env: {}, binds: [], volumes: [], tmpfs: [], network: appNetwork(id), hosts: [],
    labels: { [LABEL.sandbox]: id, [LABEL.gen]: String(gen), [LABEL.kind]: "app", [EXTRA.service]: svc.name },
    user: null, readOnly: false, command: [], entrypoint: null, resources: { ...spec.limits, shm: false }, runtimeClass: c.runtime,
    securityOpts: ["no-new-privileges"], capDrop: [], capAdd: [],
  };
  return appInputs(base, { id, gen, spec, isMain: false }, svc, c);
}

/** The `docker run` line of one of an app's other services. */
export const serviceArgs = (id: string, gen: number, spec: AppSpecOf & { one: AppService }, c: Ctx): string[] => dockerArgs(serviceInputs(id, gen, spec, c));

// What a closed task's workspace volume drops (launcher api.ts): in each repo clone only git-ignored directories (found by name, checked with git check-ignore) of these unmistakably regenerable names (a dist, build or target folder may hold what an agent wrote) (never
// a tracked file or an ignored file the agent may have written, such as .env), and the home's package caches. A marker tells the
// next run on the volume (runner agent.ts) that dependencies must be installed again.
const REGENERABLE = ["node_modules", ".next", ".nuxt", ".turbo", "coverage"];
export const TRIM_SCRIPT = [
  "set -e",
  // check-ignore, never `git clean` with a pathspec: a glob that matches nothing there still cleans every ignored path.
  `for d in /workspace/*/; do [ -e "$d.git" ] || continue; find "$d" -name .git -prune -o -type d \\( ${REGENERABLE.map((n) => `-name '${n}'`).join(" -o ")} \\) -print -prune | while IFS= read -r x; do if git -c safe.directory='*' -C "$d" check-ignore -q "$x"; then rm -rf "$x"; fi; done; done`,
  "rm -rf /workspace/.aidenhq/home/.bun/install/cache /workspace/.aidenhq/home/.npm",
  `mkdir -p /workspace/.aidenhq && : > /workspace/${TRIM_MARKER}`,
].join("\n");

// The cache's size cap (launcher api.ts): everything in it goes when it holds more than `max` bytes.
export const capScript = (max: number) => `[ "$(du -sk ${PKG_CACHE} | cut -f1)" -le ${Math.floor(max / 1024)} ] || find ${PKG_CACHE} -mindepth 1 -delete`;

import { join } from "node:path";
import { EXTRA } from "./docker.ts";
import { containerName, LABEL, type LaunchSpec, type Limits } from "./protocol.ts";

export type Ctx = { state: string; runtime: string; network: string; boxUrl: string; user: string; now: number; envFile?: string };

export const runDir = (state: string, id: string) => join(state, "runs", id);
export const outDir = (state: string, id: string) => join(runDir(state, id), "out");
export const inDir = (state: string, id: string) => join(runDir(state, id), "in");
export const loginDir = (state: string) => join(state, "claude-login");

// Checks and builds carry no limits of their own on the wire.
const FIXED: Limits = { memoryMb: 6144, cpus: 2, pids: 1024 };
const BUILD_USER = "1000:1000";
const JUDGE = /^[a-z0-9][a-z0-9._-]*$/;
const BUILDER = /@sha256:[0-9a-f]{64}$/;
// No comma: the tag is one `--output` option of buildctl.
const TAG = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_.-]+)?$/;

export const CACHES = ["npm", "bun", "pnpm"] as const;

export class Refused extends Error {}

const limits = (l: Limits) => ["--memory", `${l.memoryMb}m`, "--memory-swap", `${l.memoryMb}m`, "--cpus", String(l.cpus), "--pids-limit", String(l.pids)];

// Secrets go in a 0600 env file the launcher deletes once docker has read it, never on the command line.
export const sessionSecrets = (token: string): Record<string, string> => ({ AIDENHQ_SANDBOX_TOKEN: token, OPENROUTER_API_KEY: token });

// The `docker run` line for one run, ported from legacy dockerRunArgs, jobMounts, checkMounts, buildRunArgs and claudeBoxArgs.
export function runArgs(id: string, gen: number, spec: LaunchSpec, c: Ctx): string[] {
  const out = outDir(c.state, id), inn = inDir(c.state, id), resolv = `${join(c.state, "resolv.conf")}:/etc/resolv.conf:ro`;
  const labels = (extra: Record<string, string> = {}) =>
    Object.entries({ [LABEL.sandbox]: id, [LABEL.gen]: String(gen), [LABEL.kind]: spec.kind, ...extra }).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const head = (l: Limits, o: { user?: string; shm?: boolean; hardened?: boolean; extra?: Record<string, string> } = {}) => [
    "run", "-d", "--name", containerName(id, gen), `--runtime=${c.runtime}`, "--init", "--network", c.network, ...limits(l),
    ...(o.shm === false ? [] : ["--shm-size", "1g"]),
    ...(o.hardened === false ? [] : ["--security-opt", "no-new-privileges"]),
    "--user", o.user ?? c.user, ...labels(o.extra),
  ];
  const v = (...m: string[]) => m.flatMap((x) => ["-v", x]);

  if (spec.kind === "session") {
    const cache = (n: string) => `${join(c.state, "cache", n)}:/opt/aidenhq/cache/${n}`;
    const env = {
      AIDENHQ_GATEWAY_URL: c.boxUrl, OPENROUTER_BASE_URL: `${c.boxUrl}/api/v1`, HOME: "/workspace/.aidenhq/home", GIT_TERMINAL_PROMPT: "0",
      npm_config_cache: "/opt/aidenhq/cache/npm", BUN_INSTALL_CACHE_DIR: "/opt/aidenhq/cache/bun", npm_config_store_dir: "/opt/aidenhq/cache/pnpm",
    };
    return [
      ...head(spec.limits), ...(c.envFile ? ["--env-file", c.envFile] : []), ...Object.entries(env).flatMap(([k, x]) => ["-e", `${k}=${x}`]), "-w", "/workspace",
      ...v(resolv, `${out}:/aidenhq-out`, `${inn}:/aidenhq-in:ro`, ...CACHES.map(cache), ...(spec.volume ? [`${spec.volume}:/workspace`] : [])),
      spec.image,
    ];
  }

  if (spec.kind === "check") {
    if (spec.judge !== undefined && !JUDGE.test(spec.judge)) throw new Refused(`judge "${spec.judge}" is not a folder name`);
    if (spec.judge === "ws") throw new Refused("judge ws is the workspace");
    const [cmd, ...rest] = spec.command;
    return [
      ...head(FIXED, { extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs) } }), "-e", "HOME=/aidenhq-out/home", "-w", "/workspace",
      ...v(resolv, `${join(inn, "ws")}:/workspace${spec.readOnly ? ":ro" : ""}`, `${out}:/aidenhq-out`, ...(spec.judge ? [`${join(inn, spec.judge)}:/aidenhq-judge:ro`] : [])),
      "--entrypoint", cmd ?? "", spec.image, ...rest,
    ];
  }

  if (spec.kind === "build") {
    if (!BUILDER.test(spec.builder)) throw new Refused("builder must be an image pinned by digest");
    if (!TAG.test(spec.tag)) throw new Refused(`tag "${spec.tag}" is not an image tag`);
    // Rootless BuildKit needs SETUID/SETGID for newuidmap, so no-new-privileges stays off; no shm, socket or secret.
    return [
      ...head(FIXED, { user: BUILD_USER, shm: false, hardened: false, extra: { [EXTRA.deadline]: String(c.now + spec.timeoutMs), [EXTRA.tag]: spec.tag } }),
      "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", ...v(resolv, `${inn}:/ctx:ro`, `${out}:/out`),
      "--entrypoint", "buildctl-daemonless.sh", spec.builder,
      "build", "--frontend", "dockerfile.v0", "--local", "context=/ctx", "--local", "dockerfile=/ctx",
      "--output", `type=docker,name=${spec.tag},dest=/out/image.tar`, "--metadata-file", "/out/meta.json",
    ];
  }

  // claude: the one kind that holds the owner's login, a standing box the kernel's adapter runs `claude` in.
  return [
    ...head(spec.limits), "-e", "HOME=/claude", "-e", "CLAUDE_CONFIG_DIR=/claude", "-w", "/tmp",
    ...v(resolv, `${loginDir(c.state)}:/claude`), spec.image, "sleep", "infinity",
  ];
}

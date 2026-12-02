// The build box: an instance-repo image built by digest-pinned rootless BuildKit in a fresh gVisor box (docs/design/sandboxing.md "Build box"). It gets the context read-only, an out folder and the public resolvers; no socket, secret, host credential or private network (computers network, public Internet only; ops/vm/computer-net.sh).
// Flags: rootless BuildKit needs SETUID/SETGID for newuidmap, so no-new-privileges is left off; Docker's embedded DNS fails under runsc, so the resolv.conf mount is required. A RUN that upgrades libc6 kills the box (gVisor): kernel/src/local-images.ts names it.

/** BuildKit v0.35.1, rootless. Moving it changes every instance image's input hash (scripts/compiler/services.ts localTag), so each rebuilds once. */
export const BUILDER_IMAGE = "docker.io/moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be";
/**
 * What builds a hosted image: the build broker's one fixed docker step (not BuildKit), named here as its recipe. It stands in
 * BuildKit's pin in a hosted image's cache key, so a release that moves the pin leaves every built image in place; change it
 * only when the broker's step changes what an image holds, which rebuilds every hosted instance's once. Its value is the pin
 * hosted records were first keyed with (a frozen string, not a BuildKit to pull), so those records still match.
 */
export const HOSTED_BUILDER = "docker.io/moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be";
/** The builder a build's cache key names on this runtime. */
export const builderOf = (env: (k: string) => string | undefined) => (env("AIDENHQ_RUNTIME") === "kubernetes" ? HOSTED_BUILDER : BUILDER_IMAGE);
export const BUILDER_REF = /^docker\.io\/moby\/buildkit:[\w.-]+@sha256:[0-9a-f]{64}$/;
export const LOCAL_TAG = /^aidenhq-local\/[a-z0-9][a-z0-9-]{0,127}:[0-9a-f]{16}$/;
export const BUILD_ID = /^b-[0-9a-f]{16}$/;
export const BUILD_LABELS = { "aidenhq.keep": "true", "aidenhq.local": "1" };
export const BUILD_USER = "1000:1000";

export function buildArgv(tag: string): string[] {
  return ["build", "--frontend", "dockerfile.v0", "--local", "context=/ctx", "--local", "dockerfile=/ctx",
    ...Object.entries(BUILD_LABELS).flatMap(([k, v]) => ["--opt", `label:${k}=${v}`]),
    "--output", `type=docker,name=${tag},dest=/out/image.tar`, "--metadata-file", "/out/meta.json"];
}

export function buildMounts({ resolvConf, context, out }: { resolvConf: string; context: string; out: string }): string[] {
  return [`${resolvConf}:/etc/resolv.conf:ro`, `${context}:/ctx:ro`, `${out}:/out`];
}

export function buildRunArgs({ name, network, limits, mounts, build, tag, builder }: {
  name: string; network: string; limits: { memory: string; cpus: number | string; pids: number | string }; mounts: string[]; build: string; tag: string; builder: string;
}): string[] {
  const args = ["run", "-d", "--name", name, "--runtime=runsc", "--init", "--network", network,
    "--memory", limits.memory, "--memory-swap", limits.memory, "--cpus", String(limits.cpus), "--pids-limit", String(limits.pids),
    "--user", BUILD_USER, "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID",
    "--label", "aidenhq.computer=1", "--label", "aidenhq.agent=build", "--label", `aidenhq.build=${build}`];
  for (const m of mounts) args.push("-v", m);
  args.push("--entrypoint", "buildctl-daemonless.sh", builder, ...buildArgv(tag));
  return args;
}

// The build box: an image of code from the instance repo, built by a digest-pinned rootless BuildKit in a fresh gVisor box
// (docs/design/sandboxing.md "Build box"). The box gets the build context read-only, an out folder for the image tarball and
// BuildKit's metadata, and the public resolvers; nothing else: no socket, no secret, no host credential, no private network
// (it runs on the computers network, whose host rule keeps it to the public Internet; ops/vm/computer-net.sh). The kernel
// (kernel/src/local-images.ts) stages the context, waits for the box, checks the tarball and loads it.
//
// The flags are the ones the build spike settled on the EX44 (2026-11-30): rootless BuildKit needs SETUID and SETGID for its
// newuidmap, and no-new-privileges breaks that, so it is left off; Docker's embedded DNS does not work under runsc, so the
// resolv.conf mount is required. A RUN that upgrades libc6 kills the box (gVisor): kernel/src/local-images.ts names it.

/**
 * BuildKit v0.35.1, rootless (moby/buildkit, released 2026-11-19). Moving it moves every instance image's input hash
 * (scripts/compiler/services.ts localTag), so each one rebuilds once.
 */
export const BUILDER_IMAGE = "docker.io/moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be";
/** A builder the launcher runs: moby/buildkit, by digest. */
export const BUILDER_REF = /^docker\.io\/moby\/buildkit:[\w.-]+@sha256:[0-9a-f]{64}$/;
/** The tag a build box writes: an instance image's, never another (the kernel checks the tarball against it before load). */
export const LOCAL_TAG = /^aidenhq-local\/[a-z0-9][a-z0-9-]{0,127}:[0-9a-f]{16}$/;
/** A build's id (the kernel's): its folders are `<work_dir>/builds/<id>/{ctx,out}`. */
export const BUILD_ID = /^b-[0-9a-f]{16}$/;
/** The labels every instance image carries: the 48 h image prune skips it (ops/prune-computer-images.sh decides). */
export const BUILD_LABELS = { "aidenhq.keep": "true", "aidenhq.local": "1" };
/** The image's own user (uid 1000, with its subuid ranges): the out folder must be writable by it. */
export const BUILD_USER = "1000:1000";

/** The in-box command: BuildKit's daemonless wrapper (the container's entrypoint) and its build arguments; the context's own Dockerfile. */
export function buildArgv(tag: string): string[] {
  return ["build", "--frontend", "dockerfile.v0", "--local", "context=/ctx", "--local", "dockerfile=/ctx",
    ...Object.entries(BUILD_LABELS).flatMap(([k, v]) => ["--opt", `label:${k}=${v}`]),
    "--output", `type=docker,name=${tag},dest=/out/image.tar`, "--metadata-file", "/out/meta.json"];
}

/** The box's bind mounts: the public resolvers, the context read-only and the out folder. Nothing else. */
export function buildMounts({ resolvConf, context, out }: { resolvConf: string; context: string; out: string }): string[] {
  return [`${resolvConf}:/etc/resolv.conf:ro`, `${context}:/ctx:ro`, `${out}:/out`];
}

/** The `docker run` line of one build: detached, so the kernel waits on it and reads its log; /job/release removes it. */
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

import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type Box, docker, ensureImage, EXTRA, RUN_MS } from "./docker.ts";
import { containerName, LABEL, type RunnerSpec } from "./protocol.ts";
import { Problem, type Runners } from "./runtime.ts";

// The self-hosted GitHub Actions runners (the ci module's), ported from legacy's aidenhq-ci-runner@ units and ops/ci-runner.sh:
// one fresh container per job, exactly the container legacy ran (runc, its own CI network, no capability, no mount, no socket,
// no secret of the install, public DNS, 8 GB, 4 CPUs, 2048 pids, removed when it exits). The registration token is copied in
// as a file before the container starts; the entrypoint (core/modules/ci/runner/start.sh) deletes it before it registers.

/** The CI network the updater makes with core/launcher/computer-net.sh (legacy's values, so a migrated host's is adopted): no
 * host port, no LAN, no tailnet, no other container. */
export const CI_NET = { name: "aidenhq-ci", bridge: "ahq-ci", subnet: "10.231.4.0/24", gateway: "10.231.4.1" } as const;
const RUNNER_LIMITS = { memory: "8g", cpus: "4", pids: "2048" };
/** Where the entrypoint reads its one start file (a folder of the image's runner user). */
export const START_FILE = "/opt/aidenhq/start/runner";

/** The `docker create` line: legacy's container, never the launcher's sandbox runtime (CI jobs need runc's writable, executable root). */
export function runnerCreateArgs(id: string, gen: number, spec: RunnerSpec, image: string): string[] {
  const labels = { [LABEL.sandbox]: id, [LABEL.gen]: String(gen), [LABEL.kind]: "runner", [EXTRA.config]: spec.config, [EXTRA.image]: image };
  return [
    "create", "--name", containerName(id, gen), "--runtime=runc", "--init", "--rm", "--network", CI_NET.name,
    "--dns", "1.1.1.1", "--dns", "8.8.8.8",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--memory", RUNNER_LIMITS.memory, "--memory-swap", RUNNER_LIMITS.memory, "--cpus", RUNNER_LIMITS.cpus, "--pids-limit", RUNNER_LIMITS.pids,
    ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
    "--entrypoint", "/opt/aidenhq/start.sh", image,
  ];
}

/** The start file: data the entrypoint parses line by line (never sources). Every value was checked by RunnerSpec. */
export function startFile(spec: RunnerSpec): string {
  return [`url=https://github.com/${spec.org}`, `group=${spec.group ?? ""}`, `allowed=${spec.allowed.join(" ")}`, `token=${spec.token}`, ""].join("\n");
}

const NetInfo = z.array(
  z.object({
    Options: z.record(z.string(), z.string()).nullable(),
    IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string().optional(), Gateway: z.string().optional() })).nullable() }),
  }),
);
/** Whether the CI network is exactly computer-net.sh's (its bridge, so the firewall rule names it; no container-to-container traffic). */
async function ciNetworkReady(): Promise<boolean> {
  const r = await docker(["network", "inspect", CI_NET.name]);
  const net = r.exitCode === 0 ? NetInfo.parse(JSON.parse(r.stdout))[0] : undefined;
  const ipam = net?.IPAM.Config?.[0];
  return net?.Options?.["com.docker.network.bridge.name"] === CI_NET.bridge && net.Options["com.docker.network.bridge.enable_icc"] === "false" && ipam?.Subnet === CI_NET.subnet && ipam.Gateway === CI_NET.gateway;
}

/** A runner is busy while it runs a job: only a job starts Runner.Worker (an idle runner has just Runner.Listener; legacy fleet-pause). */
export async function runnerBusy(name: string): Promise<boolean> {
  const r = await docker(["top", name], { timeoutMs: 15_000 });
  // A runner Docker can't read is treated as busy: its job is never cancelled on a guess.
  return r.exitCode !== 0 || /Runner\.Worker/.test(r.stdout);
}

/**
 * Creates the container, copies the start file in and starts it. The host copy of the file lives only for the copy, in the
 * launcher's 0700 state folder; a container that did not start is removed, so a retry never finds a half-made one.
 */
export async function startRunner(o: { state: string; id: string; gen: number; spec: RunnerSpec; image: string; timeoutMs: number; firewall(): boolean }): Promise<void> {
  const name = containerName(o.id, o.gen);
  const dir = join(o.state, "env");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `${o.id}-g${o.gen}.runner`);
  try {
    const made = await docker(runnerCreateArgs(o.id, o.gen, o.spec, o.image), { timeoutMs: o.timeoutMs });
    if (made.exitCode !== 0) throw new Error(`docker create: ${made.stderr.trim().slice(0, 300)}`);
    // Readable by the image's runner user once inside (Docker copies it as root): the folder it lands in is that user's own, so the entrypoint can delete it.
    writeFileSync(file, startFile(o.spec), { mode: 0o644 });
    chmodSync(file, 0o644);
    const cp = await docker(["cp", file, `${name}:${START_FILE}`], { timeoutMs: 60_000 });
    if (cp.exitCode !== 0) throw new Error(`docker cp: ${cp.stderr.trim().slice(0, 300)}`);
    rmSync(file, { force: true });
    // The firewall rule again, right before the start: the updater removes every runner container (made ones too) when it fails to load it.
    if (!o.firewall()) throw new Error("the CI firewall rule is not in place");
    const started = await docker(["start", name], { timeoutMs: 60_000 });
    if (started.exitCode !== 0) throw new Error(`docker start: ${started.stderr.trim().slice(0, 300)}`);
  } catch (e) {
    await docker(["rm", "-f", name], { timeoutMs: 30_000 });
    throw e;
  } finally {
    rmSync(file, { force: true });
  }
}

/** CI runners on this server's Docker, on the CI network and firewall the updater makes. */
export function dockerRunners(cfg: Config): Runners {
  return {
    async prepare(image) {
      if (!cfg.ciFirewall || !existsSync(cfg.ciFirewall) || !(await ciNetworkReady())) throw new Problem(503, "busy", "the CI network or its firewall rule is not in place (the updater makes both)");
      await ensureImage(image, RUN_MS, (e) => new Problem(503, "busy", `pulling ${image}: ${e.slice(0, 300)}`));
    },
    start: (id, gen, spec, image) => startRunner({ state: cfg.state, id, gen, spec, image, timeoutMs: RUN_MS, firewall: () => Boolean(cfg.ciFirewall && existsSync(cfg.ciFirewall)) }),
    busy: runnerBusy,
  };
}

/** Start files a launcher that died mid-start left in its state folder: removed when it starts again. */
export function scrubStartFiles(state: string): void {
  const dir = join(state, "env");
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) if (f.endsWith(".runner")) rmSync(join(dir, f), { force: true });
}

/** Runners on another image than the launcher's own (an older release's), idle: removed so the next start uses the new image.
 * A busy one keeps its job and is replaced when that ends. */
export async function retireOldRunners(list: Box[], image: string | undefined): Promise<void> {
  for (const b of list) {
    if (b.kind !== "runner") continue;
    // By Docker's id: the slot's next runner takes the same name.
    if (b.state === "running" && b.image !== (image ?? null) && !(await runnerBusy(b.cid))) await docker(["rm", "-f", b.cid], { timeoutMs: 30_000 });
  }
}

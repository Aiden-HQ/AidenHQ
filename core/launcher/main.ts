import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { controlServer, sweepJobs } from "./api.ts";
import { JOB_KEEP_MS } from "./kinds.ts";
import { loadConfig, type Config } from "./config.ts";
import { daemonGone, docker, dockerRuntime, RUN_MS } from "./docker.ts";
import type { Box, Runtime } from "./runtime.ts";
import { scrubPreparing } from "./preparing.ts";
import { boxServer } from "./forward.ts";
import { joinCanary, joinMembers } from "./appnet.ts";
import { retireOldRunners, scrubStartFiles } from "./runner.ts";
import { Hint, LABEL, LAUNCHER_HEADER } from "./protocol.ts";

// Sweeps that find Docker unreachable, `sweepMs` apart, before the launcher exits.
const GONE_SWEEPS = 6;
// The longest the launcher goes without a sweep: what a missed event waits.
const BACKSTOP_MS = 60_000;

async function runtimeOf(cfg: Config) {
  if (cfg.runtime) return cfg.runtime;
  const r = await docker(["info", "--format", "{{json .Runtimes}}"]);
  if (r.exitCode !== 0) throw new Error(`docker is not reachable: ${r.stderr.trim()}`);
  return "runsc" in z.record(z.string(), z.unknown()).parse(JSON.parse(r.stdout)) ? "runsc" : "runc";
}

// Boxes sit on the network computer-net.sh makes: its bridge, subnet, gateway and no box-to-box traffic. Anything else is refused.
const NetInfo = z.array(
  z.object({
    Options: z.record(z.string(), z.string()).nullable(),
    IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string().optional(), Gateway: z.string().optional() })).nullable() }),
  }),
);
async function checkNetwork(cfg: Config) {
  const want = cfg.network;
  const r = await docker(["network", "inspect", want.name]);
  const net = r.exitCode === 0 ? NetInfo.parse(JSON.parse(r.stdout))[0] : undefined;
  const ipam = net?.IPAM.Config?.[0];
  const ok =
    net?.Options?.["com.docker.network.bridge.name"] === want.bridge &&
    net.Options["com.docker.network.bridge.enable_icc"] === "false" &&
    ipam?.Subnet === want.subnet &&
    ipam.Gateway === want.gateway;
  if (!ok) throw new Error(`network ${want.name} is missing or is not bridge ${want.bridge}, ${want.subnet} via ${want.gateway} with no box-to-box traffic: run core/launcher/computer-net.sh`);
}

// A dying box is a hint to the kernel to look now; a failed POST is dropped, the reconciler's backstop finds the exit.
async function followExits(cfg: Config, rt: Runtime, signal: AbortSignal, changed: () => void) {
  for await (const e of rt.ended(signal, changed)) {
    // An app's restart policy brings it back, a job's caller waits on it itself and the next claude run starts its box: the kernel keeps no record of these to wake.
    if (e.kind === "app" || e.kind === "job" || e.kind === "claude") continue;
    const hint: Hint = { id: e.id, gen: e.gen, exitCode: e.exitCode };
    fetch(`${cfg.kernelUrl}/sandbox/hint`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}`, [LAUNCHER_HEADER]: cfg.key },
      body: JSON.stringify(hint),
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  }
}

// A check or job past its time limit is killed (timedOut is read back from when it finished). Answers the boxes, and when
// one is next due (a running one at its deadline, or in `sweepMs` for one a kill left running; a job at its removal), at the
// latest BACKSTOP_MS on.
const expire = async (cfg: Config, rt: Runtime): Promise<{ list: Box[]; next: number }> => {
  const list = await rt.list();
  const now = Date.now();
  for (const b of list) if (b.state === "running" && b.deadline !== null && b.deadline < now) await docker(["kill", b.name]);
  let next = now + BACKSTOP_MS;
  for (const b of list) {
    if (b.deadline === null) continue;
    if (b.state === "running") next = Math.min(next, b.deadline >= now ? b.deadline + 1 : now + cfg.sweepMs);
    else if (b.kind === "job") next = Math.min(next, Math.max(b.deadline + JOB_KEEP_MS, now + cfg.sweepMs));
  }
  return { list, next };
};

// A job long past its deadline is removed, an old release's idle runner too, and every app network's members and every
// canary network's gate rejoin after an apply recreates them.
const tidy = async (cfg: Config, rt: Runtime, list: Box[]) => {
  await sweepJobs(rt, cfg.state, list, Date.now());
  await retireOldRunners(list, cfg.ciRunnerImage);
  await joinMembers(cfg.apps.members);
  await joinCanary(cfg.apps.members);
};

// Sweeps when `kick`ed (a change during a sweep runs one more), when a box is next due, and `sweepMs` after a failed one.
// The tidying runs in a line of its own, so no deadline waits on it. Docker unreachable for GONE_SWEEPS sweeps (a restart's
// blip is shorter): exit, so the restart rebinds the socket.
function sweeper(cfg: Config, rt: Runtime) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let running = false, again = false, stopped = false;
  let goneSince: number | undefined;
  let untidied: Box[] | undefined;
  let tidying = false;
  const failed = (e: unknown) => console.error("launcher: sweep:", e);
  const tidyUp = async (list: Box[]) => {
    untidied = list;
    if (tidying) return;
    tidying = true;
    while (untidied && !stopped) {
      const next = untidied;
      untidied = undefined;
      try {
        await tidy(cfg, rt, next);
      } catch (e) {
        failed(e);
        clearTimeout(retry);
        retry = setTimeout(() => void kick(), cfg.sweepMs);
      }
    }
    tidying = false;
  };
  const kick = async () => {
    again = true;
    if (running || stopped) return;
    running = true;
    clearTimeout(timer);
    let next = 0;
    while (again && !stopped) {
      again = false;
      try {
        const swept = await expire(cfg, rt);
        next = swept.next;
        goneSince = undefined;
        void tidyUp(swept.list);
      } catch (e) {
        failed(e);
        next = Date.now() + cfg.sweepMs;
        goneSince = daemonGone(e) ? (goneSince ?? Date.now()) : undefined;
        if (goneSince !== undefined && Date.now() - goneSince >= (GONE_SWEEPS - 1) * cfg.sweepMs) process.exit(1);
      }
    }
    running = false;
    if (!stopped) timer = setTimeout(() => void kick(), Math.max(0, next - Date.now()));
  };
  return {
    kick: () => void kick(),
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(retry);
    },
  };
}

async function main() {
  const cfg = loadConfig(process.env);
  const runtime = await runtimeOf(cfg);
  const rt = dockerRuntime({ runtimeClass: runtime, state: cfg.state, startMs: RUN_MS, members: cfg.apps.members.map((m) => m.container) });
  await checkNetwork(cfg);
  // Docker's embedded DNS fails under gVisor, so boxes resolve through public resolvers.
  mkdirSync(cfg.state, { recursive: true });
  writeFileSync(join(cfg.state, "resolv.conf"), "nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
  scrubStartFiles(cfg.state);
  scrubPreparing(cfg.state);
  // A canary's browser looks nothing up: its one name (the gate) is a host entry, and this resolver answers nothing.
  writeFileSync(join(cfg.state, "resolv-none.conf"), "nameserver 127.0.0.1\n");
  // There is no state to load: the scan only proves Docker answers before anything listens.
  const found = await rt.list();

  const control = controlServer(cfg, rt), box = boxServer({ kernelUrl: cfg.kernelUrl, key: cfg.key, retryMs: cfg.forwardRetryMs });
  const ended = new AbortController();
  const sweeps = sweeper(cfg, rt);
  // The stream's first connection runs the first sweep.
  void followExits(cfg, rt, ended.signal, sweeps.kick).catch((e: unknown) => console.error("launcher: exits:", e));
  await Promise.all([
    new Promise<void>((r) => control.listen(cfg.control.port, cfg.control.host, r)),
    new Promise<void>((r) => box.listen(cfg.box.port, cfg.box.host, r)),
  ]);
  console.log(`launcher: ${found.length} boxes found, runtime ${runtime}, control ${cfg.control.host}:${cfg.control.port}, boxes ${cfg.box.host}:${cfg.box.port}`);
  const stop = () => {
    sweeps.stop();
    ended.abort();
    control.closeClaude();
    control.close();
    box.close();
    control.closeAllConnections();
    box.closeAllConnections();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

await main();

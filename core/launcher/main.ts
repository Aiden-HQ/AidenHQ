import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { controlServer, sweepJobs } from "./api.ts";
import { loadConfig, type Config } from "./config.ts";
import { daemonGone, docker, dockerRuntime, RUN_MS } from "./docker.ts";
import type { Runtime } from "./runtime.ts";
import { scrubPreparing } from "./preparing.ts";
import { boxServer } from "./forward.ts";
import { joinCanary, joinMembers } from "./appnet.ts";
import { retireOldRunners, scrubStartFiles } from "./runner.ts";
import { Hint, LABEL, LAUNCHER_HEADER } from "./protocol.ts";

const GONE_SWEEPS = 6;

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
async function followExits(cfg: Config, rt: Runtime, signal: AbortSignal) {
  for await (const e of rt.ended(signal)) {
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

// A check, build or job past its time limit is killed (timedOut is read back from when it finished), and a job long past it removed.
// Every app network's members and every canary network's gate rejoin after an apply recreates them.
const sweep = async (cfg: Config, rt: Runtime) => {
  const list = await rt.list();
  for (const b of list) if (b.state === "running" && b.deadline !== null && b.deadline < Date.now()) await docker(["kill", b.name]);
  await sweepJobs(rt, cfg.state, list, Date.now());
  await retireOldRunners(list, cfg.ciRunnerImage);
  await joinMembers(cfg.apps.members);
  await joinCanary(cfg.apps.members);
};

async function main() {
  const cfg = loadConfig(process.env);
  const runtime = await runtimeOf(cfg);
  const rt = dockerRuntime({ runtimeClass: runtime, state: cfg.state, startMs: RUN_MS });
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
  void followExits(cfg, rt, ended.signal).catch((e: unknown) => console.error("launcher: exits:", e));
  // Docker unreachable for GONE_SWEEPS sweeps in a row (a restart's blip is shorter): exit, so the restart rebinds the socket.
  let gone = 0;
  const timer = setInterval(
    () =>
      void sweep(cfg, rt).then(
        () => (gone = 0),
        (e: unknown) => {
          console.error("launcher: sweep:", e);
          gone = daemonGone(e) ? gone + 1 : 0;
          if (gone >= GONE_SWEEPS) process.exit(1);
        },
      ),
    cfg.sweepMs,
  );
  await Promise.all([
    new Promise<void>((r) => control.listen(cfg.control.port, cfg.control.host, r)),
    new Promise<void>((r) => box.listen(cfg.box.port, cfg.box.host, r)),
  ]);
  console.log(`launcher: ${found.length} boxes found, runtime ${runtime}, control ${cfg.control.host}:${cfg.control.port}, boxes ${cfg.box.host}:${cfg.box.port}`);
  const stop = () => {
    clearInterval(timer);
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

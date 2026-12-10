import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { controlServer, sweepJobs } from "./api.ts";
import { loadConfig, type Config } from "./config.ts";
import { boxes, daemonGone, docker } from "./docker.ts";
import { scrubPreparing } from "./preparing.ts";
import { boxServer } from "./forward.ts";
import { joinMembers } from "./appnet.ts";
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
function followExits(cfg: Config, stopped: () => boolean) {
  const Event = z.object({ Actor: z.object({ Attributes: z.record(z.string(), z.string()) }) });
  const start = () => {
    const p = spawn("docker", ["events", "--filter", `label=${LABEL.sandbox}`, "--filter", "event=die", "--format", "{{json .}}"], { stdio: ["ignore", "pipe", "ignore"] });
    createInterface({ input: p.stdout }).on("line", (line) => {
      const a = Event.safeParse(JSON.parse(line)).data?.Actor.Attributes;
      // An app's restart policy brings it back, a job's caller waits on it itself and the next claude run starts its box: the kernel keeps no record of these to wake.
      if (a?.[LABEL.kind] === "app" || a?.[LABEL.kind] === "job" || a?.[LABEL.kind] === "claude") return;
      const hint = Hint.safeParse({ id: a?.[LABEL.sandbox], gen: Number(a?.[LABEL.gen]), exitCode: a?.exitCode === undefined ? null : Number(a.exitCode) });
      if (!hint.success) return;
      fetch(`${cfg.kernelUrl}/sandbox/hint`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}`, [LAUNCHER_HEADER]: cfg.key },
        body: JSON.stringify(hint.data),
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
    });
    p.on("close", () => !stopped() && setTimeout(start, 1000));
    return p;
  };
  return start();
}

// A check, build or job past its time limit is killed (timedOut is read back from when it finished), and a job long past it removed.
// Every app network's members rejoin after an apply recreates them.
const sweep = async (cfg: Config) => {
  const list = await boxes();
  for (const b of list) if (b.state === "running" && b.deadline !== null && b.deadline < Date.now()) await docker(["kill", b.name]);
  await sweepJobs(cfg.state, list, Date.now());
  await retireOldRunners(list, cfg.ciRunnerImage);
  await joinMembers(cfg.apps.members);
};

async function main() {
  const cfg = loadConfig(process.env);
  const runtime = await runtimeOf(cfg);
  await checkNetwork(cfg);
  // Docker's embedded DNS fails under gVisor, so boxes resolve through public resolvers.
  mkdirSync(cfg.state, { recursive: true });
  writeFileSync(join(cfg.state, "resolv.conf"), "nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
  scrubStartFiles(cfg.state);
  scrubPreparing(cfg.state);
  // A canary's browser looks nothing up: its one name (the gate) is a host entry, and this resolver answers nothing.
  writeFileSync(join(cfg.state, "resolv-none.conf"), "nameserver 127.0.0.1\n");
  // There is no state to load: the scan only proves Docker answers before anything listens.
  const found = await boxes();

  const control = controlServer(cfg, runtime), box = boxServer({ kernelUrl: cfg.kernelUrl, key: cfg.key, retryMs: cfg.forwardRetryMs });
  let done = false;
  const events = followExits(cfg, () => done);
  // Docker unreachable for GONE_SWEEPS sweeps in a row (a restart's blip is shorter): exit, so the restart rebinds the socket.
  let gone = 0;
  const timer = setInterval(
    () =>
      void sweep(cfg).then(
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
    done = true;
    clearInterval(timer);
    events.kill();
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

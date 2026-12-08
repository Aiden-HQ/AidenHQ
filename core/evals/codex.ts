import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LABEL } from "../launcher/protocol.ts";
import type { SkillIndex } from "../src/loop/index.ts";
import type { Models } from "../src/models/index.ts";
import type { SandboxOpts } from "../src/runtime/index.ts";
import { codeHostFor, localCodeHost } from "../src/sandbox/index.ts";

// The Codex runtime in a replay (`--runtime codex`, ADR 0024): each case's world runs its agent as a Codex turn in a box on
// the real launcher, its model calls through the box gateway to OpenRouter on the eval key. Those calls are real spend: the
// eval's answer cache never sees them. The box is the eval's own image (codex/Dockerfile), whose shell answers from the tape.
// A launcher serves one kernel address, and a world is one case's kernel, so each world gets a launcher of its own on one
// shared box network.

const CODEX_IMAGE = "aidenhq-codex-eval:dev";
const CORE = join(import.meta.dirname, "..");
const BUILD = `docker build -f core/evals/codex/Dockerfile -t ${CODEX_IMAGE} . (from the repository root)`;

const sh = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
};
const freePort = () =>
  new Promise<number>((ok, no) => {
    const s = createServer()
      .once("error", no)
      .listen(0, "127.0.0.1", () => {
        const a: string | AddressInfo | null = s.address();
        s.close(() => (a && typeof a === "object" ? ok(a.port) : no(new Error("no port"))));
      });
  });

type CodexWorld = {
  http: { port: number };
  sandbox(skills: SkillIndex): SandboxOpts;
  /** Codex's own time per tool call (its session log's begin to end), from a run's workspace volume. */
  toolTimes(volume: string): number[];
  /** Stops the launcher and removes the world's boxes and volumes. */
  close(boxes: readonly { id: string; volume: string | null }[]): Promise<void>;
};

export type CodexEval = { image: string; world(models: Models): Promise<CodexWorld>; close(): void };

/** The eval's box network and image check; `world()` starts one launcher per case world. */
export function codexEval(o: { key: string; image?: string; log?: (msg: string, f?: Record<string, unknown>) => void }): CodexEval {
  const image = o.image ?? CODEX_IMAGE;
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0) throw new Error(`no image ${image}: build it with ${BUILD}`);
  // A launcher retires every CI runner container it finds whose image is not its own: never beside an install's runners.
  if (sh("docker", ["ps", "-aq", "--filter", `label=${LABEL.kind}=runner`]).trim()) throw new Error("this Docker runs AidenHQ CI runners: run the Codex replay on another one");
  const run = randomBytes(3).toString("hex");
  const name = `ahq-eval-${run}`;
  // A subnet no other network on this Docker holds: a few tries over random ones.
  let net: { bridge: string; subnet: string; gateway: string } | undefined;
  for (let i = 0; i < 8 && !net; i++) {
    const octet = 10 + Math.floor(Math.random() * 240);
    const n = { bridge: `ahqv${run}`, subnet: `10.232.${octet}.0/24`, gateway: `10.232.${octet}.1` };
    const made = spawnSync("docker", ["network", "create", "--subnet", n.subnet, "--gateway", n.gateway, "-o", `com.docker.network.bridge.name=${n.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", name], { stdio: "ignore" });
    if (made.status === 0) net = n;
  }
  if (!net) throw new Error("no free subnet for the eval's box network");
  const network = net;
  // Boxes reach the host's listener through Docker Desktop's host address on a Mac, and the bridge's gateway on Linux.
  const hostIp = process.platform === "linux" ? network.gateway : (sh("docker", ["run", "--rm", "--entrypoint", "getent", image, "hosts", "host.docker.internal"]).split(/\s+/)[0] ?? "");
  if (!hostIp) throw new Error("the boxes have no address for this host");
  const launchers = new Set<ChildProcess>();
  const dirs = new Set<string>();
  // An interrupted run (Ctrl-C) unwinds no world: its launchers, the boxes on its network, their volumes and the network go here.
  const interrupted = () => {
    for (const p of launchers) p.kill();
    const boxes = spawnSync("docker", ["ps", "-aq", "--filter", `network=${name}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    const volumes = boxes.flatMap((b) => spawnSync("docker", ["inspect", "-f", '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', b], { encoding: "utf8" }).stdout.split(/\s+/).filter(Boolean));
    if (boxes.length) spawnSync("docker", ["rm", "-f", ...boxes], { stdio: "ignore" });
    if (volumes.length) spawnSync("docker", ["volume", "rm", "-f", ...volumes], { stdio: "ignore" });
    spawnSync("docker", ["network", "rm", name], { stdio: "ignore" });
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    process.exit(130);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, interrupted);

  return {
    image,
    close() {
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.off(sig, interrupted);
      spawnSync("docker", ["network", "rm", name], { stdio: "ignore" });
    },
    async world(models) {
      const [kernelPort, controlPort, boxPort] = [await freePort(), await freePort(), await freePort()];
      const state = mkdtempSync(join(tmpdir(), "ahq-eval-launcher-"));
      const data = mkdtempSync(join(tmpdir(), "ahq-eval-data-"));
      dirs.add(state).add(data);
      const key = randomBytes(24).toString("hex");
      writeFileSync(join(state, "key"), key, { mode: 0o600 });
      const boxUrl = `http://${hostIp}:${boxPort}`;
      const err = openSync(join(state, "launcher.log"), "a");
      const proc: ChildProcess = spawn("bun", ["launcher/main.ts"], {
        cwd: CORE,
        env: {
          ...process.env,
          LAUNCHER_STATE: state,
          LAUNCHER_KEY_FILE: join(state, "key"),
          KERNEL_URL: `http://127.0.0.1:${kernelPort}`,
          LAUNCHER_LISTEN: `127.0.0.1:${controlPort}`,
          LAUNCHER_NETWORK: name,
          LAUNCHER_NET_BRIDGE: network.bridge,
          LAUNCHER_NET_SUBNET: network.subnet,
          LAUNCHER_NET_GATEWAY: network.gateway,
          SANDBOX_RUNTIME: "runc",
          LAUNCHER_BOX_LISTEN: `${process.platform === "linux" ? network.gateway : "127.0.0.1"}:${boxPort}`,
          LAUNCHER_BOX_URL: boxUrl,
        },
        stdio: ["ignore", "ignore", err],
      });
      closeSync(err);
      launchers.add(proc);
      const deadline = Date.now() + 30_000;
      while (!(await fetch(`http://127.0.0.1:${controlPort}/health`).then((r) => r.ok, () => false))) {
        if (Date.now() > deadline || proc.exitCode !== null) {
          proc.kill();
          const log = spawnSync("tail", ["-c", "2000", join(state, "launcher.log")], { encoding: "utf8" }).stdout;
          rmSync(data, { recursive: true, force: true });
          rmSync(state, { recursive: true, force: true });
          throw new Error(`the eval's launcher never answered: ${log.trim().slice(-500)}`);
        }
        await Bun.sleep(200);
      }
      return {
        http: { port: kernelPort },
        sandbox: (skills) => ({
          launcher: { url: `http://127.0.0.1:${controlPort}`, key: () => key, boxUrl },
          codeHost: codeHostFor({ local: localCodeHost(join(data, "local")) }),
          dataDir: data,
          scope: { listed: () => false, agentsOrgs: () => [] },
          price: (model) => {
            const c = models.catalog("openrouter");
            return c === "cold" ? "cold" : (c.models.find((m) => m.id === model) ?? "unlisted");
          },
          openrouterKey: () => o.key,
          image: () => image,
          // The eval runs no module host: an agent's skills come from the eval's own index.
          skillDir: (_ws, id) => {
            const f = skills.get(id)?.file;
            return f ? dirname(f) : undefined;
          },
          computersMax: () => 4,
          backstopMs: 300,
        }),
        toolTimes(volume) {
          const out = spawnSync("docker", ["run", "--rm", "-v", `${volume}:/w:ro`, "--entrypoint", "sh", image, "-c", "cat /w/.aidenhq/codex/sessions/*/*/*/*.jsonl 2>/dev/null"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout;
          return sessionToolTimes(out ?? "");
        },
        async close(boxes) {
          proc.kill();
          launchers.delete(proc);
          dirs.delete(state);
          dirs.delete(data);
          for (const b of boxes) {
            const ids = spawnSync("docker", ["ps", "-aq", "--filter", `label=${LABEL.sandbox}=${b.id}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
            if (ids.length) spawnSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
          }
          for (const v of new Set(boxes.flatMap((b) => (b.volume ? [b.volume] : [])))) spawnSync("docker", ["volume", "rm", "-f", v], { stdio: "ignore" });
          rmSync(data, { recursive: true, force: true });
          rmSync(state, { recursive: true, force: true });
        },
      };
    },
  };
}

/** Per-tool-call time from Codex's session log: each call's begin (an MCP call, a shell command) to its end. */
export function sessionToolTimes(log: string): number[] {
  const begun = new Map<string, number>();
  const took: number[] = [];
  for (const line of log.split("\n")) {
    let e: { timestamp?: string; payload?: { type?: string; call_id?: string } };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const t = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
    const p = e.payload;
    if (!p?.call_id || Number.isNaN(t)) continue;
    if (p.type === "mcp_tool_call_begin" || p.type === "function_call" || p.type === "custom_tool_call") begun.set(p.call_id, t);
    const began = begun.get(p.call_id);
    if ((p.type === "mcp_tool_call_end" || p.type === "function_call_output" || p.type === "custom_tool_call_output") && began !== undefined) {
      took.push(t - began);
      begun.delete(p.call_id);
    }
  }
  return took;
}

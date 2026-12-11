import { execFileSync } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { linux } from "../gates.ts";
import { until } from "../until.ts";

// What the sandbox tier's files share: a free port, the computers network the launcher runs boxes on, and the launcher as its
// own process. On Linux the network is computer-net.sh's, as on the release topology; a Docker VM (macOS) has no such host, so
// there each file makes one of the same shape on a subnet of its own.

export const core = join(import.meta.dir, "../..");
export const KEY = "launcher-key-0123456789-0123456789";

export const boundPort = (a: string | AddressInfo | null) => (a && typeof a === "object" ? a.port : 0);
export const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = boundPort(s.address());
      s.close(() => resolve(p));
    });
  });

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The computers network for this run: `bridge` names the macOS bridge, unique per file and run. */
export function boxNetwork(run: string, bridge: string) {
  const octet = 150 + Math.floor(Math.random() * 100);
  const name = linux ? "aidenhq-core-boxes" : `ahq-test-${run}`;
  const net = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };
  return {
    name,
    gateway: net.gateway,
    env: { LAUNCHER_NETWORK: name, LAUNCHER_NET_BRIDGE: net.bridge, LAUNCHER_NET_SUBNET: net.subnet, LAUNCHER_NET_GATEWAY: net.gateway, SANDBOX_RUNTIME: "runc" },
    up() {
      if (linux) execFileSync("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")], { stdio: ["ignore", "pipe", "pipe"] });
      else docker("network", "create", "--subnet", net.subnet, "--gateway", net.gateway, "-o", `com.docker.network.bridge.name=${net.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", name);
    },
    down() {
      if (!linux) docker("network", "rm", name);
    },
  };
}

/** The address a box dials for the VM's host (macOS only): boxes resolve through public resolvers, so it is dialled by address. */
export const vmHostIp = (image: string) => docker("run", "--rm", "--entrypoint", "getent", image, "hosts", "host.docker.internal").split(/\s+/)[0] ?? "";

/** Starts the launcher with `env` and resolves once its control port answers health. */
export async function startLauncher(env: Record<string, string | undefined>, controlPort: number, stderr: "inherit" | "pipe" = "inherit") {
  const proc = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env, stdout: "ignore", stderr });
  try {
    await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
  } catch (e) {
    proc.kill(9);
    await proc.exited;
    throw e;
  }
  return proc;
}

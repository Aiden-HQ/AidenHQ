import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";

const Env = z.object({
  LAUNCHER_LISTEN: z.string().default("127.0.0.1:8201"),
  // Boxes reach the launcher only here: the computers network's gateway address (computer-net.sh), exactly as legacy did.
  LAUNCHER_BOX_LISTEN: z.string().default("10.231.2.1:8200"),
  // What a box dials to reach LAUNCHER_BOX_LISTEN, when that differs (tests on a Docker VM).
  LAUNCHER_BOX_URL: z.url().optional(),
  // The same absolute path in the launcher and on the Docker host: the daemon resolves bind sources on the host.
  LAUNCHER_STATE: z.string().refine(isAbsolute, "an absolute path"),
  LAUNCHER_KEY_FILE: z.string().min(1),
  KERNEL_URL: z.url(),
  SANDBOX_RUNTIME: z.enum(["runc", "runsc"]).optional(),
  LAUNCHER_NETWORK: z.string().min(1).default("aidenhq-computers"),
});

const addr = (v: string) => {
  const i = v.lastIndexOf(":");
  const port = Number(v.slice(i + 1));
  if (i < 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`"${v}" is not host:port`);
  return { host: v.slice(0, i), port };
};

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: Record<string, string | undefined>) {
  const e = Env.parse(env);
  const key = readFileSync(e.LAUNCHER_KEY_FILE, "utf8").trim();
  if (!key) throw new Error(`${e.LAUNCHER_KEY_FILE} is empty`);
  return {
    control: addr(e.LAUNCHER_LISTEN),
    box: addr(e.LAUNCHER_BOX_LISTEN),
    boxUrl: (e.LAUNCHER_BOX_URL ?? `http://${e.LAUNCHER_BOX_LISTEN}`).replace(/\/$/, ""),
    state: e.LAUNCHER_STATE,
    key,
    kernelUrl: e.KERNEL_URL.replace(/\/$/, ""),
    runtime: e.SANDBOX_RUNTIME,
    network: e.LAUNCHER_NETWORK,
  };
}

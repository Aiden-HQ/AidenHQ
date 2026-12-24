import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { parseMembers, parsePool } from "./appnet.ts";

const Env = z.object({
  LAUNCHER_LISTEN: z.string().default("127.0.0.1:8201"),
  // Boxes reach the launcher only here: the computers network's gateway address (computer-net.sh).
  LAUNCHER_BOX_LISTEN: z.string().default("10.231.10.1:8200"),
  // What a box dials to reach LAUNCHER_BOX_LISTEN, when that differs (tests on a Docker VM).
  LAUNCHER_BOX_URL: z.url().optional(),
  // The same absolute path in the launcher and on the Docker host: the daemon resolves bind sources on the host.
  LAUNCHER_STATE: z.string().refine(isAbsolute, "an absolute path"),
  LAUNCHER_KEY_FILE: z.string().min(1),
  KERNEL_URL: z.url().refine((u) => {
    const x = new URL(u);
    return x.protocol === "http:" && x.pathname === "/" && !x.search && !x.hash && !x.username;
  }, "an http://host:port address with no path"),
  SANDBOX_RUNTIME: z.enum(["runc", "runsc"]).optional(),
  LAUNCHER_NETWORK: z.string().min(1).default("aidenhq-core-boxes"),
  // What computer-net.sh makes (its NET, BRIDGE, SUBNET, GATEWAY); the launcher refuses a network that differs.
  LAUNCHER_NET_BRIDGE: z.string().min(1).default("ahq-core-boxes"),
  LAUNCHER_NET_SUBNET: z.string().min(1).default("10.231.10.0/24"),
  LAUNCHER_NET_GATEWAY: z.string().min(1).default("10.231.10.1"),
  // The containers joined to every app network, as role=container in a fixed order (e.g. gate=<the gate>,postgres=<core
  // Postgres>); an app reaches each by its role name. Unset: apps get a network of their own and nothing else.
  LAUNCHER_APP_MEMBERS: z.string().optional(),
  // Where app networks (/28 each) come from: disjoint from the computers network and Docker's own pools.
  LAUNCHER_APP_POOL: z.string().default("10.232.0.0/16"),
  // The install's computer image: the claude box runs it (the kernel never names it). Unset: no claude box.
  LAUNCHER_CLAUDE_IMAGE: z.string().min(1).optional(),
  // The claude box's run id (its container is aidenhq-sbx-<id>-g<n>); a test launcher names its own.
  LAUNCHER_CLAUDE_RUN: z.string().regex(/^[a-z0-9_-]{1,64}$/).default("claude"),
  // The release's CI runner image (core/modules/ci/runner): the runners run it (the kernel never names it). Unset: no runners.
  LAUNCHER_CI_RUNNER_IMAGE: z.string().regex(/@sha256:[0-9a-f]{64}$/, "an image pinned by digest").optional(),
  // The file the updater writes once the CI network's firewall rule is loaded this boot: no runner starts without it.
  LAUNCHER_CI_FIREWALL: z.string().refine(isAbsolute, "an absolute path").optional(),
  // Folders (absolute, comma-separated) the host's package scan leaves out besides its fixed list: the install's own.
  // The release's own images (comma-separated references): a scan leaves them out unless the install may push to the product source.
  LAUNCHER_PRODUCT_IMAGES: z.string().default("").transform((v) => v.split(",").filter(Boolean)),
  // The compose project of the release's own stack: a container of it running a release image is the product's; the same image run
  // beside it (the owner's own) is not.
  LAUNCHER_COMPOSE_PROJECT: z.string().min(1).default("aidenhq"),
  // The room a scan target needs on the launcher's disk, in GB: under it the target is a skipped line, not a scan.
  LAUNCHER_SBOM_MIN_FREE_GB: z.coerce.number().int().nonnegative().default(30),
  // Seconds a box gets to end on SIGTERM before Docker kills it (the stop of a computer that is done, over its limit or stopped by the owner).
  LAUNCHER_STOP_GRACE_S: z.coerce.number().int().positive().max(600).default(10),
  // Milliseconds before a failed sweep (a check or job past its limit killed, an app network's members rejoined) runs again;
  // a hosted launcher also sweeps this often (a server's sweeps on Docker events).
  LAUNCHER_SWEEP_MS: z.coerce.number().int().positive().max(3_600_000).default(5000),
  // Milliseconds between a box's call being tried again while the kernel refuses connections (it is restarting).
  LAUNCHER_FORWARD_RETRY_MS: z.coerce.number().int().positive().max(60_000).default(1000),
  LAUNCHER_HOST_SKIP: z.string().default("").transform((v) => v.split(",").filter(Boolean)).pipe(z.array(z.string().refine(isAbsolute, "an absolute path"))),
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
    claudeImage: e.LAUNCHER_CLAUDE_IMAGE,
    claudeRun: e.LAUNCHER_CLAUDE_RUN,
    ciRunnerImage: e.LAUNCHER_CI_RUNNER_IMAGE,
    ciFirewall: e.LAUNCHER_CI_FIREWALL,
    hostSkip: e.LAUNCHER_HOST_SKIP,
    productImages: new Set(e.LAUNCHER_PRODUCT_IMAGES),
    composeProject: e.LAUNCHER_COMPOSE_PROJECT,
    sbomMinFreeGb: e.LAUNCHER_SBOM_MIN_FREE_GB,
    stopGraceS: e.LAUNCHER_STOP_GRACE_S,
    sweepMs: e.LAUNCHER_SWEEP_MS,
    forwardRetryMs: e.LAUNCHER_FORWARD_RETRY_MS,
    apps: { members: parseMembers(e.LAUNCHER_APP_MEMBERS), pool: parsePool(e.LAUNCHER_APP_POOL) },
    network: { name: e.LAUNCHER_NETWORK, bridge: e.LAUNCHER_NET_BRIDGE, subnet: e.LAUNCHER_NET_SUBNET, gateway: e.LAUNCHER_NET_GATEWAY },
  };
}

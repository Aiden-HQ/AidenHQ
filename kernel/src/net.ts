// Where a module's service is: its compose container's address (the kernel runs on the host, where compose service names
// don't resolve). The name a URL uses is the service's compose name (`<project>-<name>-1`) or, for a module's generated
// service, the name it declared (its `aidenhq.service` label; the compose key is `<module>-<name>`). Any of its networks'
// addresses works from the host; its module's own network is preferred. Cached ten minutes, one lookup at a time per host; a
// container change for the project or a failed connect forgets it. An IP or localhost URL is used as it is (tests).
import { execFile, spawn } from "node:child_process";

export type Target = { host: string; port: number; path: string };
const TTL_MS = 10 * 60_000;
type Inspect = (name: string) => Promise<string>;
type Watch = (reset: () => void, up?: (connected: boolean) => void) => void;
const EVENTS_RETRY_MS = 5_000;

/** Forget every cached address when a container of the project is created, started, renamed or removed: a replaced service has a new address. */
function dockerEvents(project: string): Watch {
  return (reset, up = () => {}) => {
    const start = () => {
      const events = ["create", "start", "die", "destroy", "rename", "restart"].flatMap((event) => ["--filter", `event=${event}`]);
      const child = spawn("docker", ["events", "--filter", "type=container", ...events, "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Action}}"], { stdio: ["ignore", "pipe", "ignore"] });
      child.stdout?.setEncoding("utf8").on("data", reset);
      child.on("spawn", () => up(true));
      // unref() drops the child's handle but not its stdout pipe; a short-lived caller (reconcile, a script) must still exit.
      const unref = child.stdout && Reflect.get(child.stdout, "unref");
      if (typeof unref === "function") unref.call(child.stdout);
      child.on("error", () => {});
      // A lost stream means no event can invalidate an address: drop the cache and reconnect, or a replaced container stays
      // cached for the TTL. Until Docker returns, each resolve inspects the container instead of trusting the cache.
      child.on("exit", () => {
        up(false);
        reset();
        const retry = setTimeout(start, EVENTS_RETRY_MS);
        retry.unref?.();
      });
      child.unref();
    };
    start();
  };
}

export function createResolver({ project = "aidenhq", inspect, watch }: { project?: string; inspect?: Inspect; watch?: Watch } = {}) {
  const ips = new Map<string, { ip: string; at: number }>();
  const pending = new Map<string, Promise<string>>();
  const inspectAddress = inspect ?? dockerAddress(project);
  /** Every container change returns a new generation: a lookup started before it must not put the old address back. */
  let generation = 0;
  /** While the event stream is down nothing can invalidate a cached address, so resolve inspects the container each time. */
  let watching = true;
  const reset = () => { generation++; ips.clear(); pending.clear(); };
  (watch ?? (inspect ? () => {} : dockerEvents(project)))(reset, (connected) => {
    if (watching === connected) return;
    watching = connected;
    reset();
  });
  async function resolve(urlStr: string): Promise<Target> {
    const u = new URL(urlStr);
    const port = Number(u.port || 80), path = `${u.pathname}${u.search}`;
    if (/^[\d.]+$/.test(u.hostname) || u.hostname === "localhost") return { host: u.hostname, port, path };
    const hit = ips.get(u.hostname);
    if (hit && Date.now() - hit.at < TTL_MS) return { host: hit.ip, port, path };
    let lookup = pending.get(u.hostname);
    if (!lookup) {
      const started = generation;
      lookup = (async () => {
        const ip = (await inspectAddress(u.hostname)).trim();
        if (!/^[\d.]+$/.test(ip)) throw new Error(`the service ${u.hostname} isn't running`);
        // A container event landed while this looked up: the answer is the replaced container's, so it is not cached.
        if (started === generation && watching) ips.set(u.hostname, { ip, at: Date.now() });
        return ip;
      })().finally(() => { if (pending.get(u.hostname) === lookup) pending.delete(u.hostname); });
      pending.set(u.hostname, lookup);
    }
    return { host: await lookup, port, path };
  }
  return { resolve, forget: (urlStr: string) => {
    try { ips.delete(new URL(urlStr).hostname); } catch {
      // ignore: a malformed URL names no cached address, so there is nothing to forget
    }
  } };
}

const run = (args: string[]): Promise<string> => new Promise((ok) => execFile("docker", args, { timeout: 10_000 }, (err, out) => ok(err ? "" : String(out))));

/** The container's address: on its module's network (aidenhq-mod-*) if it has one, else the backplane, else any. */
function pickAddress(networks: Record<string, { IPAddress?: string }>, project: string): string {
  const names = Object.keys(networks).sort();
  const pick = names.find((n) => n.startsWith("aidenhq-mod-") && !n.endsWith("-egress")) ?? names.find((n) => n === `${project}_backplane`) ?? names[0];
  return (pick && networks[pick]?.IPAddress) || "";
}

function dockerAddress(project: string): Inspect {
  return async (name) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return "";
    // Two containers declaring one name is a config compile refuses: answer nothing rather than pick one.
    const byLabel = (await run(["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`, "--filter", `label=aidenhq.service=${name}`])).split("\n").map((l) => l.trim()).filter(Boolean);
    if (byLabel.length > 1) return "";
    const json = await run(["inspect", "-f", "{{json .NetworkSettings.Networks}}", byLabel[0] || `${project}-${name}-1`]);
    try { return pickAddress(JSON.parse(json || "{}"), project); } catch { return ""; }
  };
}
export type Resolver = ReturnType<typeof createResolver>;

import { z } from "zod";
import { docker, EXTRA } from "./docker.ts";

// Each app has a network of its own, so no app reaches another. The launcher's members (the apps platform's gate, the core
// Postgres) are joined to every app network at fixed addresses, so an app names them through `--add-host` (Docker's DNS fails
// under gVisor) and a member recreated by an apply rejoins at the same address. An app network is a /28 from the pool:
// .1 the gateway, .2 on the members in configured order, .8-.14 the app containers. Its bridge is `ahqa<n>`, which
// computer-net.sh keeps off the host, the LAN and the tailnet, as it does for boxes.
// The pool's top /20 (a.b.240.0/20) is the canary range: app_page_canary's per-run networks (below), never an app's.
export type Member = { role: string; container: string };
export type Pool = { a: number; b: number };

const MEMBERS_MAX = 6;
// The first /28 of the canary range: app networks take the ones below it.
const CANARY_FIRST = 240 << 4;
// computer-net.sh matches this prefix.
const APP_BRIDGE = "ahqa";
const octets = (subnet: string) => subnet.split("/")[0]?.split(".").map(Number) ?? [];
const at = (base: number[], n: number) => `${base[0]}.${base[1]}.${base[2]}.${(base[3] ?? 0) + n}`;

export function parseMembers(v: string | undefined): Member[] {
  const list = (v ?? "").split(",").filter(Boolean).map((x) => {
    const [role = "", container = ""] = x.split("=");
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(role) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) throw new Error(`"${x}" is not role=container`);
    return { role, container };
  });
  if (list.length > MEMBERS_MAX) throw new Error(`at most ${MEMBERS_MAX} app network members`);
  return list;
}

export function parsePool(v: string): Pool {
  const m = /^(\d{1,3})\.(\d{1,3})\.0\.0\/16$/.exec(v);
  if (!m || Number(m[1]) > 255 || Number(m[2]) > 255) throw new Error(`"${v}" is not an a.b.0.0/16 pool`);
  return { a: Number(m[1]), b: Number(m[2]) };
}

// Each member's fixed address on one app network, as `--add-host` values.
export const memberHosts = (subnet: string, members: Member[]) => members.map((m, i) => `${m.role}:${at(octets(subnet), 2 + i)}`);

const Nets = z.array(
  z.object({
    Name: z.string(),
    Labels: z.record(z.string(), z.string()).nullable(),
    IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string().optional() })).nullable() }),
    Containers: z.record(z.string(), z.object({ Name: z.string(), IPv4Address: z.string().optional() })).nullable(),
    Created: z.string().optional(),
  }),
);

async function appNetworks(label: string = EXTRA.app) {
  const ls = await docker(["network", "ls", "-q", "--filter", `label=${label}`]);
  if (ls.exitCode !== 0) throw new Error(`docker network ls failed: ${ls.stderr.trim()}`);
  const ids = ls.stdout.split("\n").filter(Boolean);
  if (!ids.length) return [];
  const r = await docker(["network", "inspect", ...ids]);
  return Nets.parse(JSON.parse(r.stdout || "[]")).map((n) => ({
    name: n.Name,
    subnet: n.IPAM.Config?.[0]?.Subnet ?? "",
    containers: Object.values(n.Containers ?? {}).map((c) => c.Name),
    addresses: Object.values(n.Containers ?? {}).flatMap((c) => (c.IPv4Address ? [c.IPv4Address.split("/")[0] ?? ""] : [])),
    id: n.Labels?.[label] ?? "",
    created: Date.parse(n.Created ?? "") || 0,
  }));
}

// Connects every running member that is missing from an app network, at its fixed address. A member that is not running
// is joined on a later sweep.
async function join(nets: { name: string; subnet: string; containers: string[] }[], members: Member[]) {
  for (const n of nets)
    for (const [i, m] of members.entries()) {
      if (n.containers.includes(m.container)) continue;
      const r = await docker(["network", "connect", "--ip", at(octets(n.subnet), 2 + i), n.name, m.container]);
      if (r.exitCode !== 0 && !/already exists|No such container|is not running/.test(r.stderr)) throw new Error(`joining ${m.container} to ${n.name} failed: ${r.stderr.trim()}`);
    }
}

// One change to app networks at a time, so a sweep never rejoins a member to a network being removed.
let lock: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => {
  const run = lock.then(f, f);
  lock = run.catch(() => undefined);
  return run;
};

export const joinMembers = (members: Member[]) => serial(async () => (members.length ? join(await appNetworks(), members) : undefined));

// A canary network has one member, the gate, at .2. A gate recreated by an apply loses every one of them, and the members
// sweep above takes only app networks, so rejoin it: a canary running through the recreate keeps its test door.
export const joinCanary = (members: Member[]) =>
  serial(async () => {
    const gate = members.find((m) => m.role === "gate");
    if (!gate) return;
    for (const n of await appNetworks(EXTRA.canary)) {
      if (n.containers.includes(gate.container)) continue;
      const r = await docker(["network", "connect", "--ip", at(octets(n.subnet), 2), n.name, gate.container]);
      if (r.exitCode !== 0 && !/already exists|No such container|No such network|is not running/.test(r.stderr)) throw new Error(`joining ${gate.container} to ${n.name} failed: ${r.stderr.trim()}`);
    }
  });

// The app's network, made on its first start with the lowest free /28 of the pool and its members joined; returns its subnet.
export function ensureAppNetwork(name: string, id: string, pool: Pool, members: Member[]): Promise<string> {
  return serial(async () => {
    const nets = await appNetworks();
    let net = nets.find((n) => n.name === name);
    if (!net) {
      const used = new Set(nets.map((n) => n.subnet));
      const i = Array.from({ length: CANARY_FIRST }, (_, k) => k).find((k) => !used.has(`${pool.a}.${pool.b}.${k >> 4}.${(k & 15) << 4}/28`));
      if (i === undefined) throw new Error("the app network pool is full");
      const base = [pool.a, pool.b, i >> 4, (i & 15) << 4];
      const subnet = `${base.join(".")}/28`;
      const r = await docker(["network", "create", "--driver", "bridge", "-o", `com.docker.network.bridge.name=${APP_BRIDGE}${i}`, "--subnet", subnet, "--gateway", at(base, 1), "--ip-range", `${at(base, 8)}/29`, "--label", `${EXTRA.app}=${id}`, name]);
      if (r.exitCode !== 0) throw new Error(`creating ${name} failed: ${r.stderr.trim()}`);
      net = { name, subnet, containers: [], addresses: [], id, created: Date.now() };
    }
    await join([net], members);
    return net.subnet;
  });
}

// Addresses chosen for containers not started yet, per network: two starts (an app's and a job's on its network) never pick
// the same one.
const claimed = new Map<string, Set<string>>();

/**
 * `count` free addresses of the app network's container range (.8-.14) for containers about to start. An app's services
 * name each other through `--add-host` (Docker's DNS fails under gVisor), so each takes a fixed address chosen before any
 * starts. `reserved`: addresses no one else may take (an app's stopped containers keep theirs); `last`: taken only when
 * nothing else is free, in that order (the replaced generation's, its main's last, so a route the gate still holds reaches no
 * new container). Release once the containers started or failed.
 */
/** The network has too few free addresses for the claim. */
export class NoRoom extends Error {}

/** The addresses one app's network hands out: its generations' containers and the page checks on it share them. */
export const APP_ADDRESSES = 7;
export function claimAddresses(name: string, count: number, o: { reserved?: string[]; last?: string[] } = {}): Promise<{ ips: string[]; release(): void }> {
  return serial(async () => {
    const net = (await appNetworks()).find((n) => n.name === name);
    if (!net) throw new Error(`${name} does not exist`);
    const mine = claimed.get(name) ?? new Set<string>();
    const taken = new Set([...net.addresses, ...(o.reserved ?? []), ...mine]);
    const base = octets(net.subnet);
    const last = o.last ?? [];
    const free = Array.from({ length: APP_ADDRESSES }, (_, k) => at(base, 8 + k)).filter((ip) => !taken.has(ip)).sort((a, b) => last.indexOf(a) - last.indexOf(b));
    if (free.length < count) throw new NoRoom(`${name} has ${free.length} free address${free.length === 1 ? "" : "es"}, ${count} needed: an app's services and the page checks on its network share 7`);
    const ips = free.slice(0, count);
    for (const ip of ips) mine.add(ip);
    claimed.set(name, mine);
    let released = false;
    return {
      ips,
      // Once: a second release must not free an address another claim took since.
      release: () => {
        if (released) return;
        released = true;
        for (const ip of ips) mine.delete(ip);
        if (!mine.size) claimed.delete(name);
      },
    };
  });
}

// Takes an app's network away: its members first, since Docker refuses to remove a network with containers on it.
export const removeAppNetwork = (name: string) =>
  serial(async () => {
    const net = (await appNetworks()).find((n) => n.name === name);
    if (net) await dropNetwork(net);
  });

// app_page_canary's browser network (one per run): a Docker internal network (nothing leaves its subnet: no Internet, no host,
// no other network) from the canary range, with one member, the gate, at .2: the browser reaches its test door and nothing
// else. Labelled as a canary's, never as an app's, so the members sweep never joins Postgres to it. Returns the gate's address.
export const canaryNetwork = (id: string) => `aidenhq-canary-${id}`;
export function ensureCanaryNetwork(id: string, pool: Pool, members: Member[]): Promise<string> {
  return serial(async () => {
    const gate = members.findIndex((m) => m.role === "gate");
    const member = members[gate];
    if (!member) throw new Error("no gate joins app networks here: the canary has no test door to reach");
    const name = canaryNetwork(id);
    const nets = await appNetworks(EXTRA.canary);
    let net = nets.find((n) => n.name === name);
    if (!net) {
      // Every pool network counts: an app an older allocator placed in this range keeps its subnet.
      const used = new Set([...nets, ...(await appNetworks())].map((n) => n.subnet));
      const i = Array.from({ length: 4096 - CANARY_FIRST }, (_, k) => CANARY_FIRST + k).find((k) => !used.has(`${pool.a}.${pool.b}.${k >> 4}.${(k & 15) << 4}/28`));
      if (i === undefined) throw new Error("the canary network range is full");
      const base = [pool.a, pool.b, i >> 4, (i & 15) << 4];
      const subnet = `${base.join(".")}/28`;
      const r = await docker(["network", "create", "--driver", "bridge", "--internal", "-o", `com.docker.network.bridge.name=${APP_BRIDGE}${i}`, "--subnet", subnet, "--gateway", at(base, 1), "--ip-range", `${at(base, 8)}/29`, "--label", `${EXTRA.canary}=${id}`, name]);
      if (r.exitCode !== 0) throw new Error(`creating ${name} failed: ${r.stderr.trim()}`);
      net = { name, subnet, containers: [], addresses: [], id, created: Date.now() };
    }
    const ip = at(octets(net.subnet), 2);
    if (!net.containers.includes(member.container)) {
      const r = await docker(["network", "connect", "--ip", ip, name, member.container]);
      if (r.exitCode !== 0 && !/already exists/.test(r.stderr)) throw new Error(`joining ${member.container} to ${name} failed: ${r.stderr.trim()}`);
    }
    return ip;
  });
}

const dropNetwork = async (n: { name: string; containers: string[] }) => {
  for (const c of n.containers) await docker(["network", "disconnect", "-f", n.name, c]);
  const r = await docker(["network", "rm", n.name]);
  if (r.exitCode !== 0) throw new Error(`removing ${n.name} failed: ${r.stderr.trim()}`);
};
// Takes a canary's network away (the gate first), when its run ends.
export const removeCanaryNetwork = (id: string) =>
  serial(async () => {
    const net = (await appNetworks(EXTRA.canary)).find((n) => n.name === canaryNetwork(id));
    if (net) await dropNetwork(net);
  });
// Every canary network whose run has no container left (a caller or launcher that died mid-run), taken away. A network made
// in the last two minutes may be waiting for its container to start, so it is left for a later sweep.
export const sweepCanaryNetworks = (runs: Set<string>, now: number) =>
  serial(async () => {
    for (const n of await appNetworks(EXTRA.canary)) if (!runs.has(n.id) && now - n.created > 120_000) await dropNetwork(n);
  });

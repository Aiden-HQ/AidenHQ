// Where an HTTP connection may reach: anything its owner configured except this host, the platform's own addresses and metadata.
// One function for Test and calls, enforced on the resolved address as the socket opens (a second DNS answer can't slip past it).
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

export interface Policy {
  /** Resolves `host` (a name or an address literal) and throws when any answer is refused. */
  resolve(host: string): Promise<{ address: string; family: number }[]>;
  /** `lookup` for http(s).request. */
  lookup: (host: string, opts: { all?: boolean }, done: (err: Error | null, address?: unknown, family?: number) => void) => void;
}

const unmapped = (ip: string) => ip.replace(/^::ffff:/i, "");

export function createPolicy(o: { kernelUrl: string; allow?: string[] }): Policy {
  const base = new BlockList();
  for (const [net, prefix] of [["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16]] as const) base.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of [["::", 128], ["::1", 128], ["fe80::", 10]] as const) base.addSubnet(net, prefix, "ipv6");
  // The container's own networks: the platform's services live there.
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) {
      const prefix = Number(i.cidr?.split("/")[1]);
      if (i.cidr && prefix > 0) base.addSubnet(i.address, prefix, i.family === "IPv4" ? "ipv4" : "ipv6");
    }
  const kernelHost = new URL(o.kernelUrl).hostname;
  const allow = new Set(o.allow ?? []);
  const blocked = (ip: string) => !allow.has(ip) && base.check(unmapped(ip), isIP(unmapped(ip)) === 4 ? "ipv4" : "ipv6");
  let kernel = { at: 0, addrs: new Set<string>() };
  const kernelAddrs = async () => {
    if (Date.now() - kernel.at < 60_000) return kernel.addrs;
    const found = await new Promise<string[]>((r) => dnsLookup(kernelHost, { all: true }, (err, a) => r(err ? [] : a.map((x) => x.address))));
    kernel = { at: Date.now(), addrs: new Set(found) };
    return kernel.addrs;
  };
  async function resolve(host: string) {
    const name = host.replace(/^\[|\]$/g, "");
    const addrs = await new Promise<{ address: string; family: number }[]>((res, rej) => dnsLookup(name, { all: true }, (err, a) => (err ? rej(err) : res(a))));
    const kernelSet = await kernelAddrs();
    const bad = addrs.find((a) => !allow.has(a.address) && (blocked(a.address) || kernelSet.has(a.address)));
    if (bad || !addrs.length) throw new Error(`refused ${host}: it is a platform or local address`);
    return addrs;
  }
  return {
    resolve,
    lookup: (host, opts, done) =>
      resolve(host).then(
        (addrs) => (opts.all ? done(null, addrs) : done(null, addrs[0]?.address, addrs[0]?.family)),
        (err) => done(err as Error),
      ),
  };
}

/** The configured origin plus base path, a normalised path and a query: nothing else is reachable. */
export function target(baseUrl: URL, basePath: string, path: string, query?: Record<string, unknown>): URL {
  if (/[\\?#\0]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) throw new Error("the path must be a plain path on the API's host (put parameters in query)");
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { throw new Error("the path is not valid"); }
  if (decoded.split("/").some((s) => s === ".." || s === ".") || /[\\\0]/.test(decoded)) throw new Error("the path may not contain . or .. segments");
  const base = basePath.replace(/\/+$/, "");
  const url = new URL(`${baseUrl.origin}${base}${path.startsWith("/") ? "" : "/"}${path}`);
  if (url.origin !== baseUrl.origin || (url.pathname !== base && !url.pathname.startsWith(`${base}/`))) throw new Error("the path leaves the API's base path");
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  return url;
}

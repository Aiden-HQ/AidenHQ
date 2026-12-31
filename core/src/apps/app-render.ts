import { isIP } from "node:net";

// The kernel's checks before a page render: an app's path is plain, and a web
// page's host is public. The firewall of the boxes network (computer-net.sh) is what keeps a render off the host, the LAN,
// the tailnet and other containers, redirects and DNS rebinding included; this check refuses the obvious cases early.

const badSegment = (s: string) => s.startsWith(";") || /^(\.|\.\.)(;|$)/.test(s);

/** A plain absolute path with an optional plain query: no '..', '//', fragment or escape. Refuses rather than normalizes. */
export function plainPath(path: string): string {
  const [p = "", ...q] = path.split("?");
  const query = q.join("?");
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/.test(p) || p.includes("//") || p.split("/").some(badSegment)) throw new Error(`bad path ${JSON.stringify(path.slice(0, 200))}: a plain absolute path, only A-Z a-z 0-9 . _ ~ ! $ & ' ( ) * + , ; = : @ - / in the path (no '..', '//' or % escapes)`);
  if (q.length > 1 || !/^[A-Za-z0-9._~=&%+,:-]*$/.test(query)) throw new Error(`bad query string in ${JSON.stringify(path.slice(0, 200))}`);
  return path;
}

// Not public: this host, the LAN, Docker networks, the tailnet (CGNAT), link-local and cloud metadata, multicast, reserved,
// documentation and benchmark ranges. IPv6: only global unicast that isn't documentation or a v4 translation.
const V4_BLOCKED: [string, number][] = [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]];
const v4 = (ip: string) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return !V4_BLOCKED.some(([net, bits]) => Math.floor(v4(ip) / 2 ** (32 - bits)) === Math.floor(v4(net) / 2 ** (32 - bits)));
  if (kind !== 6) return false;
  // Only 2000::/3 global unicast (excludes ::, ::1, ::ffff:v4, 64:ff9b::, fc00::/7, fe80::/10, ff00::/8).
  const first = parseInt(ip.toLowerCase().split(":")[0] || "0", 16);
  if (first < 0x2000 || first > 0x3fff) return false;
  // Documentation, and 6to4 (it embeds a v4 address).
  return !/^2001:0?db8:/i.test(ip) && !/^2002:/i.test(ip);
}

export type Lookup = (host: string) => Promise<{ address: string }[]>;

/** http(s), no userinfo, at most 2,000 characters, every address the host resolves to public, and at least one of them IPv4. */
export async function publicUrl(raw: string, lookup: Lookup): Promise<URL> {
  if (raw.length > 2000) throw new Error("url too long (max 2000)");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`not an http(s) URL: ${JSON.stringify(raw.slice(0, 200))}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`only http and https URLs (got ${u.protocol})`);
  if (u.username || u.password) throw new Error("no user:password@ in http(s) URLs");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  // ignore: a name that doesn't resolve is refused just below
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host).catch(() => []);
  if (!addrs.length) throw new Error(`${host} doesn't resolve`);
  const bad = addrs.find((a) => !isPublicIp(a.address));
  if (bad) throw new Error(`${host} is not a public address (${bad.address})`);
  // The boxes network has no IPv6 (computer-net.sh drops it): a host with only IPv6 addresses cannot be reached, so it is
  // refused here with the reason rather than failing at navigation.
  if (!addrs.some((a) => isIP(a.address) === 4)) throw new Error(`${host} has only IPv6 addresses, and the renderer's network has no IPv6: use a page that also answers on IPv4`);
  return u;
}

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import WebSocket from "ws";
import { errText } from "../kinds/index.ts";

// Ported from services/remote-mcp/src/policy.ts. Module HTTP may reach the wider world, never this host, private or
// link-local networks or metadata addresses. The check runs on the resolved address as the socket opens, so a second
// DNS answer can't slip past it.
export type NetPolicy = {
  // Plain http and any port for credentials: a test's fake vendor only.
  allowHttp: boolean;
  resolve(host: string, port: number): Promise<LookupAddress[]>;
  // A pinned request: the same check is the socket's lookup.
  // `timeoutMs` bounds the whole exchange, not just a quiet socket; `signal` ends it early. With `onData` the body
  // streams to it (an SSE stream) instead of being collected, and `onResponse` hears the status first.
  // `own`: the url is a service of the calling connection's own module (`ownServiceUrl`), on its module network: the one private
  // address a request may reach. The caller derives it; nothing a vendor or a setting says can set it.
  request(url: URL, o: { method: string; headers: Record<string, string>; body?: Buffer; timeoutMs: number; maxBytes: number; onData?(chunk: string): void; onResponse?(status: number, headers: Record<string, string>): void; onConnect?(): void; signal?: AbortSignal; own?: boolean }): Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;
  // A websocket held open to a url (ws/wss, or http/https as `request` takes): the same address check is its socket's lookup.
  // Text frames reach `onMessage`; `onClose` is told once why the socket ended, however it ended.
  websocket(url: URL, o: { headers: Record<string, string>; maxBytes: number; onOpen(): void; onMessage(text: string): void; onClose(why: string): void }): { send(text: string): Promise<void>; close(): void };
};

// The address a socket would really reach: an IPv4-mapped IPv6 address (in any spelling) checks as its IPv4 address.
function canonical(ip: string): { address: string; family: "ipv4" | "ipv6" } | undefined {
  const v = isIP(ip);
  if (v === 4) return { address: ip, family: "ipv4" };
  if (v !== 6) return undefined;
  const norm = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(norm);
  if (m) {
    const n = (parseInt(m[1] ?? "0", 16) << 16) | parseInt(m[2] ?? "0", 16);
    return { address: [24, 16, 8, 0].map((s) => (n >>> s) & 255).join("."), family: "ipv4" };
  }
  return { address: norm, family: "ipv6" };
}

// `allow` holds exact `address:port` pairs (a test's fake vendor on loopback); nothing else is exempt. `lookup` replaces
// DNS (a test's names).
const headersOf = (h: http.IncomingHttpHeaders): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(", ") : v;
  return out;
};

// A held socket is pinged this often, and ended when nothing (a pong, a frame) came back in a whole interval: a peer that
// vanished without a close would otherwise hold its lease for ever.
const HEARTBEAT_MS = 30_000;

export function netPolicy(o: { allow?: string[]; lookup?(host: string): Promise<LookupAddress[]>; allowHttp?: boolean; heartbeatMs?: number } = {}): NetPolicy {
  const base = new BlockList();
  for (const [net, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) base.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) base.addSubnet(net, prefix, "ipv6");
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      const prefix = Number(i.cidr?.split("/")[1]);
      if (i.cidr && prefix > 0) base.addSubnet(i.address, prefix, i.family === "IPv4" ? "ipv4" : "ipv6");
    }
  }
  const allow = new Set(o.allow ?? []);
  const blocked = (ip: string, port: number) => {
    const a = canonical(ip);
    if (!a) return true;
    if (allow.has(`${a.address}:${port}`)) return false;
    return base.check(a.address, a.family);
  };
  // The narrower set an own service may be on: the private networks Docker puts a module's network on, never the
  // metadata, link-local, multicast or host-interface ranges the general blocklist also covers. Loopback is exempt only
  // where the test allow-list names it.
  const privateNet = new BlockList();
  for (const [net, prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) privateNet.addSubnet(net, prefix, "ipv4");
  privateNet.addSubnet("fc00::", 7, "ipv6");
  const isPrivate = (ip: string, port: number) => {
    const a = canonical(ip);
    if (!a) return false;
    if (allow.has(`${a.address}:${port}`)) return true;
    return privateNet.check(a.address, a.family);
  };
  async function resolve(host: string, port: number): Promise<LookupAddress[]> {
    const name = host.replace(/^\[|\]$/g, "");
    const addrs = o.lookup ? await o.lookup(name) : await new Promise<LookupAddress[]>((res, rej) => dnsLookup(name, { all: true }, (err, a) => (err ? rej(err) : res(a))));
    if (!addrs.length || addrs.some((a) => blocked(a.address, port))) throw new Error(`refused ${host}: it is a private, local or metadata address`);
    return addrs;
  }
  const pinned = (port: number) => (host: string, opts: { all?: boolean | undefined }, cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void) =>
    resolve(host, port).then(
      (a) => (opts.all ? cb(null, a) : cb(null, a[0]?.address ?? "", a[0]?.family)),
      (err: unknown) => cb(err instanceof Error ? err : new Error(String(err)), ""),
    );
  // The inverse check, for an own service only: every address the name resolves to is private.
  const privateOnly = (port: number) => (host: string, opts: { all?: boolean | undefined }, cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void) =>
    (o.lookup ? o.lookup(host) : new Promise<LookupAddress[]>((res, rej) => dnsLookup(host, { all: true }, (err, a) => (err ? rej(err) : res(a))))).then(
      (a) => {
        if (!a.length || a.some((x) => !isPrivate(x.address, port))) return cb(new Error(`refused ${host}: a module's own service is on its private network, and this name resolves elsewhere`), "");
        return opts.all ? cb(null, a) : cb(null, a[0]?.address ?? "", a[0]?.family);
      },
      (err: unknown) => cb(err instanceof Error ? err : new Error(String(err)), ""),
    );
  return {
    allowHttp: o.allowHttp ?? false,
    resolve,
    websocket(url, r) {
      const port = Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));
      const literal = url.hostname.replace(/^\[|\]$/g, "");
      let closed = false;
      let beat: ReturnType<typeof setInterval> | undefined;
      const end = (why: string) => {
        if (closed) return;
        closed = true;
        // Every terminal path stops the heartbeat, a refused upgrade (which `ws` never reports as a close) included.
        clearInterval(beat);
        r.onClose(why);
      };
      // An address literal never goes through `lookup`, so it is checked here.
      if (isIP(literal) && blocked(literal, port)) {
        queueMicrotask(() => end(`refused ${literal}: it is a private, local or metadata address`));
        return { send: () => Promise.reject(new Error("the socket is not open")), close: () => undefined };
      }
      let sock: WebSocket;
      try {
        sock = new WebSocket(url, { headers: r.headers, lookup: pinned(port), maxPayload: r.maxBytes, followRedirects: false, handshakeTimeout: 30_000 });
      } catch (err) {
        queueMicrotask(() => end(errText(err)));
        return { send: () => Promise.reject(new Error("the socket is not open")), close: () => undefined };
      }
      let heard = true;
      beat = setInterval(() => {
        if (sock.readyState !== WebSocket.OPEN) return;
        if (!heard) return sock.terminate();
        heard = false;
        sock.ping();
      }, o.heartbeatMs ?? HEARTBEAT_MS);
      beat.unref();
      sock.on("pong", () => (heard = true));
      sock.on("open", r.onOpen);
      sock.on("message", (data, isBinary) => {
        heard = true;
        if (isBinary) return sock.close(1003, "text frames only");
        r.onMessage(data.toString("utf8"));
      });
      sock.on("error", (err) => end(err.message));
      sock.on("unexpected-response", (_req, res) => {
        end(`the server answered ${res.statusCode ?? 0} to the upgrade`);
        res.destroy();
      });
      sock.on("close", (code, reason) => end(`closed with code ${code}${reason.length ? `: ${reason.toString("utf8")}` : ""}`));
      return {
        send: (text) => new Promise<void>((ok, fail) => sock.send(text, (err) => (err ? fail(err) : ok()))),
        close: () => sock.close(1000),
      };
    },
    request(url, r) {
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      const lib = url.protocol === "https:" ? https : http;
      // An address literal never goes through `lookup`, so it is checked here.
      const literal = url.hostname.replace(/^\[|\]$/g, "");
      if (isIP(literal) && (r.own || blocked(literal, port))) return Promise.reject(new Error(`refused ${literal}: it is a private, local or metadata address`));
      return new Promise((done, fail) => {
        let response: http.IncomingMessage | undefined;
        const req = lib.request(
          url,
          {
            method: r.method,
            // Some vendors refuse a request with no User-Agent (GitHub does); a module's own read may name its own.
            headers: Object.keys(r.headers).some((k) => k.toLowerCase() === "user-agent") ? r.headers : { ...r.headers, "user-agent": "AidenHQ" },
            // An own-service request never shares a pooled socket (another connection's request to that name must not ride on it), and
            // its name must resolve to a private address, as a container on the module's network does: a name a DNS search domain
            // answers from outside is refused, so its credential never leaves this host.
            ...(r.own ? { agent: false, lookup: privateOnly(port) } : { lookup: pinned(port) }),
          },
          (res) => {
            response = res;
            const parts: Buffer[] = [];
            let size = 0;
            r.onResponse?.(res.statusCode ?? 0, headersOf(res.headers));
            // Streamed text is decoded across chunks, so a character split between two packets arrives whole.
            const text = new TextDecoder("utf-8");
            res.on("data", (c: Buffer) => {
              if (r.onData) return r.onData(text.decode(c, { stream: true }));
              size += c.length;
              if (size > r.maxBytes) {
                req.destroy(new Error(`the response is over ${r.maxBytes} bytes`));
                return;
              }
              parts.push(c);
            });
            res.on("end", () => {
              const rest = r.onData ? text.decode() : "";
              if (rest) r.onData?.(rest);
              done({ status: res.statusCode ?? 0, headers: headersOf(res.headers), body: Buffer.concat(parts) });
            });
            res.on("error", fail);
          },
        );
        // Once the socket is connected the request may reach the server: a caller deciding whether a write left needs that.
        if (r.onConnect) {
          const connected = r.onConnect;
          req.on("socket", (sock) => {
            if (!sock.connecting) connected();
            else sock.once("connect", connected);
          });
        }
        // Once a response has begun it is the response that ends: Bun reports destroying a request whose response has
        // already arrived as an unhandled error.
        r.signal?.addEventListener("abort", () => (response ?? req).destroy(new Error("the call ended")));
        const timer = setTimeout(() => req.destroy(new Error("the request ran past the call's deadline")), r.timeoutMs);
        req.on("close", () => clearTimeout(timer));
        req.on("error", fail);
        req.end(r.body);
      });
    },
  };
}

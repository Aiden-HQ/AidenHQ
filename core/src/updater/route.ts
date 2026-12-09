// Route verification (plan p7 Task 4): no URL is printed that was not verified on its real route. Probes run from the host over the real
// route, and every failure names the hop that failed. The only external dependency is the route itself: no hosted check.
import { originOf, redirectHost, redirectPorts, type Exposure } from "./compose.ts";
import { signinHost } from "./caddy.ts";
import { errText } from "../kinds/index.ts";

export type Reply = { status: number; body: string; location?: string } | { error: string };
/** What the checks read from the machine; tests fake it, `hostProbe` is the real one. */
export type Probe = {
  /** One GET with full TLS verification and no redirect following. */
  get(url: string, headers?: Record<string, string>): Promise<Reply>;
  /** The listening TCP sockets (`ss -ltn`): local address and port. */
  listeners(): Promise<{ addr: string; port: number }[]>;
  /** The tailnet name and address of this host, or null when it is not on one. */
  tailnet(): Promise<{ name: string; ip: string } | null>;
  /** Every callback path the enabled modules' sign-ins declare (`GET /v1/signin/routes`). */
  callbacks(): Promise<string[]>;
  /** Whether ufw is active, and whether it allows 443. */
  ufw(): Promise<{ active: boolean; allows443: boolean }>;
  sleep(ms: number): Promise<void>;
  now(): number;
};

type RouteResult = { ok: true; url: string; notes: string[] } | { ok: false; hop: string };
const MARK = "aidenhq-ready";
const WAIT_MS = 180_000;
const POLL_MS = 5_000;

const answered = (r: Reply): r is { status: number; body: string } => "status" in r;
const ready = (r: Reply) => answered(r) && r.status >= 200 && r.status < 300 && r.body.includes(MARK);

// A callback with no state must answer 400 ("missing state"): a 401 means it wants a session, a 404 that nothing serves it.
async function callbackHop(probe: Probe, origin: string): Promise<string | null> {
  for (const path of await probe.callbacks()) {
    const r = await probe.get(`${origin}${path}?probe=1`);
    if (!answered(r)) return `sign-in callback ${origin}${path} did not answer (${r.error})`;
    if (r.status === 401) return `sign-in callback ${origin} requires a session`;
    if (r.status === 404) return `sign-in callback ${origin}${path} is not served`;
    if (r.status !== 400) return `sign-in callback ${origin}${path} answered ${r.status}, expected 400`;
  }
  return null;
}

// The apps gate answers behind Caddy on the loopback door: `GET /.aidenhq/live` is a plain 200 with the body `aidenhq-gate`.
async function gateHop(probe: Probe, mode: string): Promise<string | null> {
  const r = await probe.get("http://127.0.0.1:3130/.aidenhq/live");
  return answered(r) && r.status === 200 && r.body.includes("aidenhq-gate") ? null : `${mode}: the apps gate did not answer on 127.0.0.1:3130`;
}

// The board itself answers at the origin (not only the kernel's /ready): its sign-in options are a JSON document naming the login.
async function boardHop(probe: Probe, origin: string, label: string): Promise<string | null> {
  const r = await probe.get(`${origin}/api/sign-in`);
  return answered(r) && r.status === 200 && r.body.includes('"login"') ? null : `${label}: the board did not answer at ${origin}`;
}

// Each kept legacy address answers with a redirect to the board's origin (path kept), so an old bookmark or link still lands. Asked
// once, after the board answered: Caddy serves every site of its file or none, and a miss is a note, never a failed route.
async function redirectNotes(probe: Probe, e: Exposure, host: string): Promise<string[]> {
  const origin = originOf(e);
  const notes: string[] = [];
  // A cloudflare install's old sign-in hostname answers on 443 only.
  if (e.mode === "cloudflare" && host) {
    const r = await probe.get(`https://${host}/ready`);
    if (!answered(r)) notes.push(`the old address https://${host} did not answer (${r.error})`);
    else if (r.status !== 308 || r.location !== `${origin}/ready`) notes.push(`the old address https://${host} answered ${r.status}${r.location ? ` to ${r.location}` : ""}, not a redirect to ${origin}`);
  }
  for (const p of redirectPorts(e)) {
    const at = p === 443 ? `https://${host}` : `https://${host}:${p}`;
    const r = await probe.get(`${at}/ready`);
    if (!answered(r)) notes.push(`the old address ${at} did not answer (${r.error})`);
    else if (r.status !== 308 || r.location !== `${origin}/ready`) notes.push(`the old address ${at} answered ${r.status}${r.location ? ` to ${r.location}` : ""}, not a redirect to ${origin}`);
  }
  return notes;
}

// Polls until /ready answers (a new certificate takes a while) or the wait ends; the last reply says why.
async function waitReady(probe: Probe, url: string, ms: number, accept: (r: Reply) => boolean = ready): Promise<Reply> {
  const end = probe.now() + ms;
  for (;;) {
    const r = await probe.get(url);
    if (accept(r) || probe.now() >= end) return r;
    await probe.sleep(POLL_MS);
  }
}

/** Verifies one mode's real route; the URL it returns is the one safe to print. */
export async function verifyRoute(e: Exposure, probe: Probe, o: { waitMs?: number; gate?: boolean } = {}): Promise<RouteResult> {
  const wait = o.waitMs ?? WAIT_MS;
  const fail = (hop: string): RouteResult => ({ ok: false, hop });
  // What this kernel itself answers at /ready (its release and install id): a name that points at another AidenHQ's tunnel or
  // host would answer with that one's, so a route counts only when it returns exactly this body.
  const local = e.mode === "local" ? undefined : await waitReady(probe, "http://127.0.0.1:3121/ready", wait);
  if (local !== undefined && !ready(local)) return fail(`${e.mode}: this kernel does not answer on 127.0.0.1:3121`);
  const elsewhere = (mode: string, name: string) => `${mode}: ${name} answers, but as another AidenHQ install: it is not this one`;
  const ours = (r: Reply) => ready(r) && (local === undefined || (answered(local) && answered(r) && r.body === local.body));
  switch (e.mode) {
    case "local": {
      const open = await probe.listeners();
      for (const port of [3121, 3130]) {
        const on = open.filter((l) => l.port === port).map((l) => l.addr);
        if (on.length === 0) return fail(`local: nothing listens on ${port}`);
        // Loopback only, except the LAN variant's 3121 on the one LAN address the owner chose (never every interface).
        const allowed = port === 3121 && e.lan ? [e.ip] : [];
        const wide = on.filter((a) => a !== "127.0.0.1" && !allowed.includes(a));
        if (wide.length) return fail(`local: ${port} is bound to ${wide[0]}, expected 127.0.0.1`);
        if (port === 3121 && e.lan && !on.includes(e.ip)) return fail(`local: 3121 is not published on the LAN address ${e.ip}`);
      }
      if (!ready(await waitReady(probe, "http://127.0.0.1:3121/ready", wait))) return fail("local: the board did not answer on 127.0.0.1:3121");
      // The LAN variant is browsed at its LAN address (the board's origin): that is the URL printed, so it is the one probed.
      if (e.lan && !ready(await waitReady(probe, `http://${e.ip}:3121/ready`, wait))) return fail(`local: the board did not answer on ${e.ip}:3121`);
      const bh = await boardHop(probe, "http://127.0.0.1:3121", "local");
      if (bh) return fail(bh);
      const gh = o.gate === false ? null : await gateHop(probe, "local");
      if (gh) return fail(gh);
      const cb = await callbackHop(probe, "http://localhost:3121");
      if (cb) return fail(cb);
      return { ok: true, url: e.lan ? `http://${e.ip}:3121` : "http://localhost:3121", notes: e.lan ? ["sign-ins on this address finish by paste-back"] : [] };
    }
    case "public": {
      const ufw = await probe.ufw();
      if (ufw.active && !ufw.allows443) return fail("public: ufw is active and does not allow 443");
      const r = await waitReady(probe, `https://${e.ip}/ready`, wait, ours);
      if (!ours(r)) return fail(ready(r) ? elsewhere("public", e.ip) : answered(r) ? `public: ${e.ip}:443 answered ${r.status}` : /certificate|TLS|SSL|verify/i.test(r.error) ? `public: no certificate for ${e.ip} after ${Math.round(wait / 1000)} s (is 443 blocked upstream?)` : `public: ${e.ip}:443 not reachable from this host`);
      const bh = await boardHop(probe, `https://${e.ip}`, "public");
      if (bh) return fail(bh);
      const gh = o.gate === false ? null : await gateHop(probe, "public");
      if (gh) return fail(gh);
      // The sign-in name has its own certificate, ordered after the IP's: it gets its own wait before a callback is judged.
      const sr = await waitReady(probe, `https://${signinHost(e.ip)}/ready`, wait, ours);
      if (!ours(sr)) return fail(ready(sr) ? elsewhere("public", signinHost(e.ip)) : `public: no certificate for ${signinHost(e.ip)} after ${Math.round(wait / 1000)} s`);
      const cb = await callbackHop(probe, `https://${signinHost(e.ip)}`);
      if (cb) return fail(cb);
      return { ok: true, url: `https://${e.ip}`, notes: await redirectNotes(probe, e, e.ip) };
    }
    case "tailscale": {
      const t = await probe.tailnet();
      if (!t || t.name !== e.name) return fail("tailscale: this host is not on a tailnet");
      const board = originOf(e);
      const r = await waitReady(probe, `${board}/ready`, wait, ours);
      if (!ours(r)) return fail(ready(r) ? elsewhere("tailscale", e.name) : `tailscale: ${board} did not answer`);
      const bh = await boardHop(probe, board, "tailscale");
      if (bh) return fail(bh);
      const gh = o.gate === false ? null : await gateHop(probe, "tailscale");
      if (gh) return fail(gh);
      const cb = await callbackHop(probe, board);
      if (cb) return fail(cb);
      return { ok: true, url: board, notes: await redirectNotes(probe, e, e.name) };
    }
    case "cloudflare": {
      const board = originOf(e);
      const name = new URL(board).host;
      const r = await waitReady(probe, `${board}/ready`, wait, ours);
      if (!ours(r)) return fail(ready(r) ? elsewhere("cloudflare", name) : answered(r) && (r.status === 530 || /1033|tunnel/i.test(r.body)) ? "cloudflare: tunnel not connected" : `cloudflare: ${name} did not answer`);
      const bh = await boardHop(probe, board, "cloudflare");
      if (bh) return fail(bh);
      const gh = o.gate === false ? null : await gateHop(probe, "cloudflare");
      if (gh) return fail(gh);
      // A migrated install's board is at its own hostname, which is the origin its callbacks are registered at: `signin.<domain>` may
      // have no DNS record there.
      const cb = await callbackHop(probe, e.board ? board : `https://signin.${e.domain}`);
      if (cb) return fail(cb);
      return { ok: true, url: board, notes: await redirectNotes(probe, e, redirectHost(e) ?? "") };
    }
  }
}

const ZERO = { active: false, allows443: false };

/** The real probe: `fetch` for the GETs, and `ss`, `tailscale`, `ufw` and `ip` for the host's own facts. */
export function hostProbe(run: (argv: string[]) => Promise<{ code: number; out: string }>, o: { probeKey?: string } = {}): Probe {
  return {
    async get(url, headers) {
      try {
        const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...(headers ? { headers } : {}) });
        const location = res.headers.get("location");
        return { status: res.status, body: await res.text(), ...(location ? { location } : {}) };
      } catch (e) {
        return { error: errText(e) };
      }
    },
    async listeners() {
      const r = await run(["ss", "-ltnH"]);
      return r.out.split("\n").flatMap((line) => {
        const local = line.trim().split(/\s+/)[3] ?? "";
        const at = local.lastIndexOf(":");
        const port = Number(local.slice(at + 1));
        return at > 0 && Number.isInteger(port) ? [{ addr: local.slice(0, at), port }] : [];
      });
    },
    async tailnet() {
      const r = await run(["tailscale", "status", "--json"]);
      if (r.code !== 0) return null;
      try {
        const self: unknown = JSON.parse(r.out).Self;
        const dns = typeof self === "object" && self !== null && "DNSName" in self ? String(self.DNSName).replace(/\.$/, "") : "";
        const ips = typeof self === "object" && self !== null && "TailscaleIPs" in self && Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.map(String) : [];
        const ip = ips.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
        return dns && ip ? { name: dns, ip } : null;
      } catch {
        return null;
      }
    },
    async callbacks() {
      const r = await this.get("http://127.0.0.1:3121/v1/signin/routes", o.probeKey ? { "x-aidenhq-probe": o.probeKey } : undefined);
      if (!answered(r) || r.status !== 200) throw new Error("the kernel did not list its sign-in callbacks");
      const paths: unknown = JSON.parse(r.body).callbacks;
      // The whole list or nothing: a malformed entry fails the check instead of being skipped (a callback never tested).
      if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !/^\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(p))) throw new Error("the kernel's sign-in callback list is malformed");
      return paths.map(String);
    },
    async ufw() {
      const r = await run(["ufw", "status"]);
      if (r.code !== 0 || !/^Status: active/m.test(r.out)) return ZERO;
      return { active: true, allows443: /^443(\/tcp)?\s+ALLOW/m.test(r.out) };
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

import { expect, test } from "bun:test";
import { verifyRoute, type Exposure, type Probe, type Reply } from "../../src/updater/index.ts";

const READY: Reply = { status: 200, body: "aidenhq-ready core-2026.12.20" };
const GATE: Reply = { status: 200, body: "aidenhq-gate" };
const BOARD: Reply = { status: 200, body: '{"login":"password","issuer":null}' };
type World = { replies: Record<string, Reply>; listeners: { addr: string; port: number }[]; tailnet: { name: string; ip: string } | null; callbacks: string[]; ufw: { active: boolean; allows443: boolean } };

function probe(over: Partial<World> = {}): Probe & { asked: string[]; clock: { t: number } } {
  const w: World = { replies: {}, listeners: [{ addr: "127.0.0.1", port: 3121 }, { addr: "127.0.0.1", port: 3130 }], tailnet: null, callbacks: ["/google/callback", "/callback"], ufw: { active: false, allows443: false }, ...over };
  const asked: string[] = [];
  const clock = { t: 0 };
  return {
    asked, clock,
    get: async (url) => (asked.push(url), w.replies[url] ?? (url === "http://127.0.0.1:3121/ready" ? READY : url === "http://127.0.0.1:3130/.aidenhq/live" ? GATE : url.endsWith("/api/sign-in") ? BOARD : url.includes("?probe=1") ? { status: 400, body: "Sign-in failed" } : { error: "connect ECONNREFUSED" })),
    listeners: async () => w.listeners,
    tailnet: async () => w.tailnet,
    callbacks: async () => w.callbacks,
    ufw: async () => w.ufw,
    sleep: async (ms) => void (clock.t += ms),
    now: () => clock.t,
  };
}
const local: Exposure = { mode: "local", lan: false };
const pub: Exposure = { mode: "public", ip: "203.0.113.7" };
const ts: Exposure = { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" };
const hop = async (e: Exposure, p: Probe) => {
  const r = await verifyRoute(e, p, { waitMs: 15_000 });
  return r.ok ? "ok" : r.hop;
};

test("a kernel still starting is waited for before the route is judged", async () => {
  const p = probe();
  const get = p.get;
  p.get = async (url) => (url === "http://127.0.0.1:3121/ready" && p.clock.t < 6_000 ? { error: "connect ECONNREFUSED" } : get(url));
  expect((await verifyRoute(ts, p, { waitMs: 15_000 })).ok).toBe(false);
  const q = probe({ replies: { "http://127.0.0.1:3121/ready": READY } });
  const qget = q.get;
  q.get = async (url) => (url === "http://127.0.0.1:3121/ready" && q.clock.t < 6_000 ? { error: "connect ECONNREFUSED" } : qget(url));
  expect(await verifyRoute(local, q, { waitMs: 15_000 })).toMatchObject({ ok: true });
});

test("route table: local on a LAN takes the board and the apps ports on the chosen LAN address, and nothing wider", async () => {
  const lan: Exposure = { mode: "local", lan: true, ip: "192.168.1.20" };
  const on = (addr: string) => [{ addr: "127.0.0.1", port: 3121 }, { addr: "127.0.0.1", port: 3130 }, { addr: "192.168.1.20", port: 3121 }, { addr, port: 3130 }];
  const replies = { "http://192.168.1.20:3121/ready": READY };
  expect(await hop(lan, probe({ replies, listeners: on("192.168.1.20") }))).toBe("ok");
  expect(await hop(lan, probe({ replies, listeners: on("0.0.0.0") }))).toBe("local: 3130 is bound to 0.0.0.0, expected 127.0.0.1");
});

test("route table: public", async () => {
  const replies = { "https://203.0.113.7/ready": READY, "https://0-signin.203-0-113-7.sslip.io/ready": READY };
  expect(await verifyRoute(pub, probe({ replies }))).toEqual({ ok: true, url: "https://203.0.113.7", notes: [] });
  const p = probe({ replies });
  await verifyRoute(pub, p);
  expect(p.asked).toContain("https://0-signin.203-0-113-7.sslip.io/google/callback?probe=1");
  expect(await hop(pub, probe({ replies: { ...replies, "https://0-signin.203-0-113-7.sslip.io/ready": { error: "unable to verify the first certificate" } } }))).toBe("public: no certificate for 0-signin.203-0-113-7.sslip.io after 15 s");
  expect(await hop(pub, probe({ replies: { "https://203.0.113.7/ready": { error: "unable to verify the first certificate" } } }))).toBe("public: no certificate for 203.0.113.7 after 15 s (is 443 blocked upstream?)");
  expect(await hop(pub, probe())).toBe("public: 203.0.113.7:443 not reachable from this host");
  expect(await hop(pub, probe({ replies, ufw: { active: true, allows443: false } }))).toBe("public: ufw is active and does not allow 443");
  // The certificate is waited for, not given up on at the first try.
  const slow = probe();
  let tries = 0;
  const get = slow.get;
  slow.get = async (url) => (url.endsWith("/ready") && !url.startsWith("http://127") && ++tries < 3 ? { error: "unable to verify the first certificate" } : url === "https://203.0.113.7/ready" || url === "https://0-signin.203-0-113-7.sslip.io/ready" ? READY : get(url));
  expect((await verifyRoute(pub, slow, { waitMs: 60_000 })).ok).toBe(true);
  expect(tries).toBe(4);
});

test("a callback that wants a session, or is not served, fails the route naming its origin", async () => {
  const base = { "http://127.0.0.1:3121/ready": READY };
  expect(await hop(local, probe({ replies: { ...base, "http://localhost:3121/google/callback?probe=1": { status: 401, body: "" } } }))).toBe("sign-in callback http://localhost:3121 requires a session");
  expect(await hop(local, probe({ replies: { ...base, "http://localhost:3121/callback?probe=1": { status: 404, body: "" } } }))).toBe("sign-in callback http://localhost:3121/callback is not served");
  expect(await hop(local, probe({ replies: { ...base, "http://localhost:3121/callback?probe=1": { status: 200, body: "" } } }))).toBe("sign-in callback http://localhost:3121/callback answered 200, expected 400");
});

test("the apps gate must answer behind Caddy in every mode", async () => {
  const down = { "http://127.0.0.1:3130/.aidenhq/live": { status: 502, body: "bad gateway" } };
  expect(await hop(local, probe({ replies: { "http://127.0.0.1:3121/ready": READY, ...down } }))).toBe("local: the apps gate did not answer on 127.0.0.1:3130");
  expect(await hop(ts, probe({ tailnet: { name: "host.tailnet.ts.net", ip: "100.64.0.7" }, replies: { "http://127.0.0.1:3121/ready": READY, "https://host.tailnet.ts.net/ready": READY, ...down } }))).toBe("tailscale: the apps gate did not answer on 127.0.0.1:3130");
});

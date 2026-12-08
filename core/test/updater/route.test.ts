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
const cf: Exposure = { mode: "cloudflare", domain: "example.test" };
const hop = async (e: Exposure, p: Probe) => {
  const r = await verifyRoute(e, p, { waitMs: 15_000 });
  return r.ok ? "ok" : r.hop;
};

test("route table: local", async () => {
  const ok = probe({ replies: { "http://127.0.0.1:3121/ready": READY } });
  expect(await verifyRoute(local, ok)).toEqual({ ok: true, url: "http://localhost:3121", notes: [] });
  // Each declared callback path is asked on the loopback origin, with no cookie.
  expect(ok.asked).toEqual(expect.arrayContaining(["http://localhost:3121/google/callback?probe=1", "http://localhost:3121/callback?probe=1"]));
  expect(await hop(local, probe({ listeners: [{ addr: "0.0.0.0", port: 3121 }, { addr: "127.0.0.1", port: 3130 }], replies: { "http://127.0.0.1:3121/ready": READY } }))).toBe("local: 3121 is bound to 0.0.0.0, expected 127.0.0.1");
  expect(await hop(local, probe({ listeners: [{ addr: "127.0.0.1", port: 3130 }] }))).toBe("local: nothing listens on 3121");
  expect(await hop(local, probe({ replies: { "http://127.0.0.1:3121/ready": { error: "connect ECONNREFUSED" } } }))).toBe("local: the board did not answer on 127.0.0.1:3121");
});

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

test("route table: LAN-published 3121 says sign-ins finish by paste-back, and never accepts every interface", async () => {
  const lan: Exposure = { mode: "local", lan: true, ip: "192.168.1.20" };
  const replies = { "http://127.0.0.1:3121/ready": READY, "http://192.168.1.20:3121/ready": READY };
  const bound = (addrs: string[]) => [...addrs.map((addr) => ({ addr, port: 3121 })), { addr: "127.0.0.1", port: 3130 }];
  // The printed URL is the LAN origin the board is browsed at, and it is probed, not only bound.
  expect(await verifyRoute(lan, probe({ listeners: bound(["127.0.0.1", "192.168.1.20"]), replies }))).toEqual({ ok: true, url: "http://192.168.1.20:3121", notes: ["sign-ins on this address finish by paste-back"] });
  expect(await hop(lan, probe({ listeners: bound(["127.0.0.1", "192.168.1.20"]), replies: { "http://127.0.0.1:3121/ready": READY } }))).toBe("local: the board did not answer on 192.168.1.20:3121");
  expect(await hop(lan, probe({ listeners: bound(["127.0.0.1"]), replies }))).toBe("local: 3121 is not published on the LAN address 192.168.1.20");
  expect(await hop(lan, probe({ listeners: bound(["127.0.0.1", "0.0.0.0"]), replies }))).toBe("local: 3121 is bound to 0.0.0.0, expected 127.0.0.1");
  expect(await hop(lan, probe({ listeners: bound(["127.0.0.1", "192.168.1.20", "203.0.113.9"]), replies }))).toBe("local: 3121 is bound to 203.0.113.9, expected 127.0.0.1");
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

test("route table: tailscale", async () => {
  const replies = { "https://host.tailnet.ts.net/ready": READY };
  expect(await verifyRoute(ts, probe({ replies, tailnet: { name: "host.tailnet.ts.net", ip: "100.64.0.7" } }))).toEqual({ ok: true, url: "https://host.tailnet.ts.net", notes: [] });
  expect(await hop(ts, probe({ replies }))).toBe("tailscale: this host is not on a tailnet");
  expect(await hop(ts, probe({ tailnet: { name: "host.tailnet.ts.net", ip: "100.64.0.7" } }))).toBe("tailscale: host.tailnet.ts.net did not answer");
});

test("route table: cloudflare", async () => {
  const replies = { "https://board.example.test/ready": READY };
  expect(await verifyRoute(cf, probe({ replies }))).toEqual({ ok: true, url: "https://board.example.test", notes: [] });
  expect(await hop(cf, probe({ replies: { "https://board.example.test/ready": { status: 530, body: "error code: 1033" } } }))).toBe("cloudflare: tunnel not connected");
  expect(await hop(cf, probe())).toBe("cloudflare: board.example.test did not answer");
});

test("a callback that wants a session, or is not served, fails the route naming its origin", async () => {
  const base = { "http://127.0.0.1:3121/ready": READY };
  expect(await hop(local, probe({ replies: { ...base, "http://localhost:3121/google/callback?probe=1": { status: 401, body: "" } } }))).toBe("sign-in callback http://localhost:3121 requires a session");
  expect(await hop(local, probe({ replies: { ...base, "http://localhost:3121/callback?probe=1": { status: 404, body: "" } } }))).toBe("sign-in callback http://localhost:3121/callback is not served");
  expect(await hop(local, probe({ replies: { ...base, "http://localhost:3121/callback?probe=1": { status: 200, body: "" } } }))).toBe("sign-in callback http://localhost:3121/callback answered 200, expected 400");
});

test("a kernel whose board is not mounted (404 at /api/sign-in) is not a route", async () => {
  const p = probe({ replies: { "http://127.0.0.1:3121/ready": READY, "http://127.0.0.1:3121/api/sign-in": { status: 404, body: "not found" } } });
  expect(await hop(local, p)).toBe("local: the board did not answer at http://127.0.0.1:3121");
});

test("an unready kernel (held, 503) is not a route", async () => {
  expect(await hop(local, probe({ replies: { "http://127.0.0.1:3121/ready": { status: 503, body: "aidenhq-held" } } }))).toBe("local: the board did not answer on 127.0.0.1:3121");
});

test("a name that points at another AidenHQ install is not this install's route", async () => {
  const other: Reply = { status: 200, body: "aidenhq-ready core-2026.12.20 11111111-1111-1111-1111-111111111111" };
  const mine: Reply = { status: 200, body: "aidenhq-ready core-2026.12.20 22222222-2222-2222-2222-222222222222" };
  const replies = { "http://127.0.0.1:3121/ready": mine, "https://board.example.test/ready": other };
  expect(await hop(cf, probe({ replies }))).toBe("cloudflare: board.example.test answers, but as another AidenHQ install: it is not this one");
  expect(await hop(cf, probe({ replies: { ...replies, "https://board.example.test/ready": mine } }))).toBe("ok");
  // The kernel itself not answering locally fails every non-local mode before any name is asked.
  expect(await hop(cf, probe({ replies: { ...replies, "http://127.0.0.1:3121/ready": { status: 503, body: "aidenhq-held" } } }))).toBe("cloudflare: this kernel does not answer on 127.0.0.1:3121");
});

test("the apps gate must answer behind Caddy in every mode", async () => {
  const down = { "http://127.0.0.1:3130/.aidenhq/live": { status: 502, body: "bad gateway" } };
  expect(await hop(local, probe({ replies: { "http://127.0.0.1:3121/ready": READY, ...down } }))).toBe("local: the apps gate did not answer on 127.0.0.1:3130");
  expect(await hop(cf, probe({ replies: { "https://board.example.test/ready": READY, ...down } }))).toBe("cloudflare: the apps gate did not answer on 127.0.0.1:3130");
});

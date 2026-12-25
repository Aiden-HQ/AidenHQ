// The route check a settings push and an update settle run (`verifyExposure`): what each mode's route must answer, judged over a fake
// host (ss, tailscale, ufw) and a fake HTTP world, with a clock only the wait moves.
import { expect, test } from "bun:test";
import { type Exposure } from "../../src/updater/index.ts";
import { machine, ok, type Reply } from "./wire-world.ts";

const READY: Reply = { status: 200, body: "aidenhq-ready core-2026.12.20" };
const GATE: Reply = { status: 200, body: "aidenhq-gate" };
const BOARD: Reply = { status: 200, body: '{"login":"password","issuer":null}' };
const CERT = "unable to verify the first certificate";
const listen = (...l: [string, number][]) => ok(l.map(([a, p]) => `LISTEN 0 4096 ${a}:${p} 0.0.0.0:*`).join("\n"));
const LOOPBACK = listen(["127.0.0.1", 3121], ["127.0.0.1", 3130]);

type World = { replies?: Record<string, Reply | Error>; listeners?: ReturnType<typeof listen>; tailnet?: { name: string; ip: string } | null; ufw?: string; gate?: boolean; callbacks?: string[]; ready?: (url: string, t: number) => Reply | Error | undefined };

function route(w: World = {}) {
  const start = Date.parse("2026-12-10T03:30:00.000Z");
  const m = machine({
    gate: w.gate ?? true,
    start,
    exec: (argv) => {
      const c = argv.slice(0, 2).join(" ");
      if (c === "ss -ltnH") return w.listeners ?? LOOPBACK;
      if (c === "tailscale status") return w.tailnet ? ok(JSON.stringify({ Self: { DNSName: `${w.tailnet.name}.`, TailscaleIPs: [w.tailnet.ip] } })) : { code: 1, out: "", err: "not logged in" };
      if (c === "ufw status") return ok(w.ufw ?? "Status: inactive");
      return undefined;
    },
    http: (url) => {
      const set = w.replies?.[url];
      if (set instanceof Error) throw set;
      if (set) return set;
      const custom = w.ready?.(url, m.clock.t - start);
      if (custom instanceof Error) throw custom;
      if (custom) return custom;
      if (url === "http://127.0.0.1:3121/ready") return READY;
      if (url === "http://127.0.0.1:3130/.aidenhq/live") return GATE;
      if (url.endsWith("/api/sign-in")) return BOARD;
      if (url.endsWith("/v1/signin/routes")) return { status: 200, body: JSON.stringify({ callbacks: w.callbacks ?? ["/google/callback", "/callback"] }) };
      if (url.includes("?probe=1")) return { status: 400, body: "Sign-in failed" };
      return undefined;
    },
  });
  return { ...m, hop: async (e: Exposure) => {
    const r = await m.w.verifyExposure(e);
    return r.ok ? "ok" : r.hop;
  } };
}
const local: Exposure = { mode: "local", lan: false };
const pub: Exposure = { mode: "public", ip: "203.0.113.7" };
const ts: Exposure = { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" };
const tailnet = { name: "host.tailnet.ts.net", ip: "100.64.0.7" };
const publicReplies = { "https://203.0.113.7/ready": READY, "https://0-signin.203-0-113-7.sslip.io/ready": READY };

test("a kernel still starting is waited for before the route is judged", async () => {
  const slow = route({ ready: (url, t) => (url === "http://127.0.0.1:3121/ready" && t < 6_000 ? new Error("connect ECONNREFUSED") : undefined) });
  expect(await slow.hop(local)).toBe("ok");
  const never = route({ tailnet, replies: { "http://127.0.0.1:3121/ready": new Error("connect ECONNREFUSED") } });
  expect(await never.hop(ts)).toBe("tailscale: this kernel does not answer on 127.0.0.1:3121");
});

test("route table: local on a LAN takes the board and the apps ports on the chosen LAN address, and nothing wider", async () => {
  const lan: Exposure = { mode: "local", lan: true, ip: "192.168.1.20" };
  const on = (addr: string) => listen(["127.0.0.1", 3121], ["127.0.0.1", 3130], ["192.168.1.20", 3121], [addr, 3130]);
  const replies = { "http://192.168.1.20:3121/ready": READY };
  expect(await route({ replies, listeners: on("192.168.1.20") }).hop(lan)).toBe("ok");
  expect(await route({ replies, listeners: on("0.0.0.0") }).hop(lan)).toBe("local: 3130 is bound to 0.0.0.0, expected 127.0.0.1");
});

test("route table: public", async () => {
  const good = route({ replies: publicReplies });
  expect(await good.w.verifyExposure(pub)).toEqual({ ok: true, url: "https://203.0.113.7", notes: [] });
  expect(good.asked).toContain("https://0-signin.203-0-113-7.sslip.io/google/callback?probe=1");
  expect(await route({ replies: { ...publicReplies, "https://0-signin.203-0-113-7.sslip.io/ready": new Error(CERT) } }).hop(pub)).toBe("public: no certificate for 0-signin.203-0-113-7.sslip.io after 180 s");
  expect(await route({ replies: { "https://203.0.113.7/ready": new Error(CERT) } }).hop(pub)).toBe("public: no certificate for 203.0.113.7 after 180 s (is 443 blocked upstream?)");
  expect(await route().hop(pub)).toBe("public: 203.0.113.7:443 not reachable from this host");
  expect(await route({ replies: publicReplies, ufw: "Status: active\n22/tcp ALLOW Anywhere" }).hop(pub)).toBe("public: ufw is active and does not allow 443");
  // The certificate is waited for, not given up on at the first try.
  let tries = 0;
  const slow = route({ ready: (url) => (url.startsWith("https://") && url.endsWith("/ready") ? (++tries < 3 ? new Error(CERT) : READY) : undefined) });
  expect(await slow.hop(pub)).toBe("ok");
});

test("a callback that wants a session, or is not served, fails the route naming its origin", async () => {
  expect(await route({ replies: { "http://localhost:3121/google/callback?probe=1": { status: 401, body: "" } } }).hop(local)).toBe("sign-in callback http://localhost:3121 requires a session");
  expect(await route({ replies: { "http://localhost:3121/callback?probe=1": { status: 404, body: "" } } }).hop(local)).toBe("sign-in callback http://localhost:3121/callback is not served");
  expect(await route({ replies: { "http://localhost:3121/callback?probe=1": { status: 200, body: "" } } }).hop(local)).toBe("sign-in callback http://localhost:3121/callback answered 200, expected 400");
});

test("the apps gate must answer behind Caddy in every mode, when the release ships one", async () => {
  const down = { "http://127.0.0.1:3130/.aidenhq/live": { status: 502, body: "bad gateway" } };
  expect(await route({ replies: down }).hop(local)).toBe("local: the apps gate did not answer on 127.0.0.1:3130");
  expect(await route({ tailnet, replies: { "https://host.tailnet.ts.net/ready": READY, ...down } }).hop(ts)).toBe("tailscale: the apps gate did not answer on 127.0.0.1:3130");
  // A release without a gate has none to check.
  expect(await route({ gate: false, replies: down }).hop(local)).toBe("ok");
});

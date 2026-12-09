import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADER, Paths, applyExposure, carriedAddresses, carryExposure, checked, exposureStore, keptStore, appsNodeUnit, appsServeArgs, startAppsNode, legacyAppsNode, legacyTunnel, originOf, renderCaddy, renderCloudflared, renderCompose, tunnelRoutes, serveOff, servedRules, type Served, verifyRoute, withKept, type Exec, type Exposure, type ExposureOps, type LegacyAppsNode, type Kept, type Probe, type Reply } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

const NAME = "agents.tail1234.ts.net";
const ts: Exposure = { mode: "tailscale", name: NAME, ip: "100.64.0.7" };
const pub: Exposure = { mode: "public", ip: "203.0.113.7" };
const web = (port: number, proxy: string, path = "/") => ({ port, listen: "https" as const, path, proxy });
// An install from before ops/setup.sh served the board on 443: Paperclip on 443, the board on 8443, the admin listener on 8446,
// Grafana on 8444 by hand, and the module door on 8447.
const OLD_LAYOUT = {
  board: `https://${NAME}:8443`,
  admin: `https://${NAME}:8446`,
  served: [web(443, "http://127.0.0.1:3100"), web(8443, "http://127.0.0.1:3121"), web(8446, "http://127.0.0.1:3120"), web(8444, "http://127.0.0.1:3131"), web(8447, "http://127.0.0.1:3130")],
};
const KEPT: Kept = { mode: "tailscale", host: NAME, port: 8443, redirect: [8446] };

test("a legacy install keeps the board's own port, and its other addresses redirect to it", () => {
  expect(carriedAddresses("tailscale", NAME, OLD_LAYOUT)).toEqual(KEPT);
  // ops/setup.sh's layout: the board already on 443; only the admin listener's address is kept.
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}`, admin: `https://${NAME}:8446`, served: [web(443, "http://127.0.0.1:3121"), web(8446, "http://127.0.0.1:3120")] })).toEqual({ mode: "tailscale", host: NAME, redirect: [8446] });
  // No BOARD_LAN_URL: the port serve sent to the old board.
  expect(carriedAddresses("tailscale", NAME, { served: [web(8443, "http://127.0.0.1:3121/")] })?.port).toBe(8443);
  // A public board was always on 443; its admin listener's 8446 redirects.
  expect(carriedAddresses("public", "203.0.113.7", { board: "https://203.0.113.7", admin: "https://203.0.113.7:8446", served: [] })).toEqual({ mode: "public", host: "203.0.113.7", redirect: [8446] });
  // Nothing beyond 443, another host's address, or a port the core keeps for itself: nothing to keep.
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}`, served: [web(8444, "http://127.0.0.1:3131"), web(9000, "http://127.0.0.1:8080")] })).toBeNull();
  expect(carriedAddresses("tailscale", NAME, { board: "https://other.tail1234.ts.net:8443", admin: "http://localhost:3120", served: [] })).toBeNull();
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}:8447`, served: [] })).toBeNull();
  // A port the old app URLs' loopback sites take is never a kept address.
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}:3300`, served: [] })).toBeNull();
});

test("tailscale serve's status is read as one rule per mount, each turned off by its own listener and path", () => {
  const status = {
    TCP: { "443": { HTTPS: true }, "8080": { HTTP: true }, "2222": { TCPForward: "127.0.0.1:22" } },
    Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3100/" }, "/grafana": { Proxy: "http://127.0.0.1:3131" } } }, [`${NAME}:8080`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3121" } } } },
  };
  const rules = servedRules(JSON.stringify(status));
  expect(rules).toEqual([web(443, "http://127.0.0.1:3100"), web(443, "http://127.0.0.1:3131", "/grafana"), { port: 8080, listen: "http", path: "/", proxy: "http://127.0.0.1:3121" }, { port: 2222, listen: "tcp", path: "/", proxy: null }]);
  expect(rules.map(serveOff)).toEqual([["serve", "--https=443", "off"], ["serve", "--https=443", "--set-path=/grafana", "off"], ["serve", "--http=8080", "off"], ["serve", "--tcp=2222", "off"]]);
  expect(servedRules("not json")).toEqual([]);
});

test("the kept port is the board's origin: Caddy serves it there, 443 and 8446 redirect, compose publishes them on the tailnet address", () => {
  const e = withKept(ts, KEPT);
  expect(originOf(e)).toBe(`https://${NAME}:8443`);
  const caddy = renderCaddy(e, true);
  expect(caddy).toContain(`https://${NAME}:8443 {\n\timport outside`);
  for (const old of [`https://${NAME} {`, `https://${NAME}:8446 {`]) {
    const site = caddy.slice(caddy.indexOf(old));
    expect(site).toContain(`redir https://${NAME}:8443{uri} 308`);
    // A Paperclip task link from an old message opens that task on the board.
    expect(site).toContain(`redir https://${NAME}:8443/#/t/{re.task.1} 302`);
  }
  expect(caddy).toContain(`https://${NAME}:8447 {`);
  const doc = JSON.parse(renderCompose(manifest(), e, { launcher: false, moduleDoor: true }).slice(HEADER.length)) as { services: Record<string, { ports?: string[]; environment?: Record<string, string> }> };
  expect(doc.services["caddy"]?.ports).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "100.64.0.7:443:443", "100.64.0.7:8447:8447", "100.64.0.7:8443:8443", "100.64.0.7:8446:8446"]);
  expect(doc.services["kernel"]?.environment?.["AIDENHQ_BOARD_ORIGIN"]).toBe(`https://${NAME}:8443`);
  // A new install has no record: the board on 443, nothing else.
  expect(renderCaddy(withKept(ts, null))).not.toContain("redir https");
  expect(originOf(withKept(ts, null))).toBe(`https://${NAME}`);
});

test("public keeps 8446 as a redirect with the IP's certificate, opened in ufw by the updater and closed with public", async () => {
  const e = withKept(pub, { mode: "public", host: "203.0.113.7", redirect: [8446] });
  const caddy = renderCaddy(e);
  expect(caddy.slice(caddy.indexOf("https://203.0.113.7:8446 {"))).toMatch(/^https:\/\/203\.0\.113\.7:8446 \{\n\ttls \{\n\t\tissuer acme/);
  expect(originOf(e)).toBe("https://203.0.113.7");
  const opt = mkdtempSync(join(tmpdir(), "ahq-kept-"));
  const calls: string[] = [];
  const run: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: argv[0] === "ufw" ? "Status: active\n22/tcp ALLOW Anywhere" : "", err: "" });
  const ops: ExposureOps = { paths: { ...Paths, opt }, run, compose: ["docker", "compose"], rerender: async () => undefined, door: () => false, vault: () => undefined };
  await applyExposure(ops, e);
  expect(calls).toContain("ufw allow 8446/tcp");
  expect(existsSync(join(opt, "ufw-8446-added"))).toBe(true);
  await applyExposure(ops, { mode: "local", lan: false });
  expect(calls).toContain("ufw delete allow 8446/tcp");
  expect(existsSync(join(opt, "ufw-8446-added"))).toBe(false);
});

test("a kept port the core needs for itself never reaches a config file", () => {
  for (const port of [8447, 3121, 8444, 80]) expect(() => checked({ ...ts, port } as Exposure)).toThrow();
  expect(() => checked({ ...ts, port: 8443, redirect: [8443] } as Exposure)).toThrow(/board's own/);
  expect(() => checked({ ...pub, redirect: [443] } as Exposure)).toThrow(/board's own/);
  expect(checked(withKept(ts, KEPT))).toEqual({ ...ts, port: 8443, redirect: [8446] });
});

test("a settings push or a switch away and back resolves to the same kept address: no switch, no moved board", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-kept-"));
  const kept = keptStore(dir);
  kept.write(KEPT);
  const expo = exposureStore(dir);
  expo.write(withKept(ts, kept.read()));
  // config.ts compares the stored exposure with a fresh resolve by their JSON: the kept fields make them equal.
  expect(JSON.stringify(expo.read())).toBe(JSON.stringify(withKept(ts, kept.read())));
  // Another host (a renamed node) or another mode does not get them.
  expect(withKept({ ...ts, name: "other.tail1234.ts.net" }, KEPT)).toEqual({ ...ts, name: "other.tail1234.ts.net" });
  expect(withKept(pub, KEPT)).toEqual(pub);
});

// What the host serves at the cutover: legacy's rules, an owner's own one on 9000, and one on 8447 that is not legacy's gate.
const RULES = [...OLD_LAYOUT.served, web(8443, "http://127.0.0.1:3121", "/old"), web(9000, "http://127.0.0.1:8080"), web(8447, "http://10.0.0.5:3130", "/x")];
function carry(o: { current?: Exposure; mode?: string | null; kept?: Kept | null; addresses?: typeof OLD_LAYOUT; ok?: boolean; notes?: string[]; tunnel?: string; node?: LegacyAppsNode; nodeFails?: boolean } = {}) {
  const log: string[] = [];
  let record = o.kept ?? null;
  const switched: Exposure[] = [];
  const vault = new Map<string, string>();
  const deps = {
    mode: o.mode === undefined ? "tailscale" : o.mode,
    current: o.current ?? ({ mode: "local", lan: false } as Exposure),
    addresses: async () => (log.push("addresses"), o.addresses ?? OLD_LAYOUT),
    resolve: async (mode: string, domain?: string) => (mode === "public" ? pub : mode === "cloudflare" ? { mode: "cloudflare" as const, domain: domain ?? "" } : ts),
    appsNode: async () => o.node ?? null,
    startNode: async (n: LegacyAppsNode) => {
      log.push(`node ${n.name} ${n.ports.map((p) => p.port).join(",")}`);
      if (o.nodeFails) throw new Error("tailscaled would not start");
    },
    tunnel: async () => ({ yaml: o.tunnel ?? "", base: D, credentials: async () => (log.push("credentials"), '{"TunnelID":"x"}') }),
    vault: { get: (n: string) => vault.get(n), put: (n: string, v: string) => void (vault.set(n, v), log.push(`vault ${n}`)) },
    kept: { read: () => record, write: (k: Kept) => void ((record = k), log.push("keep")) },
    retire: async (pick: (r: Served) => boolean) => void log.push(`retire ${RULES.filter(pick).map((r) => `${r.port}${r.path}`).join(",")}`),
    switch: async (_p: Exposure, next: Exposure) => (switched.push(next), o.ok === false ? { ok: false as const, hop: "tailscale: did not answer", restored: true } : { ok: true as const, url: originOf(next), notes: o.notes ?? [] }),
  };
  return { deps, log, switched, record: () => record };
}

test("the bridge records the addresses before touching serve, turns off only the rules Caddy takes over, and switches to the kept origin", async () => {
  const c = carry();
  await carryExposure(c.deps);
  // Grafana's 8444, the owner's 9000 and a non-legacy mount on 8447 stay; legacy's door on 8447 goes (Caddy serves the door when there is one).
  expect(c.log).toEqual(["addresses", "keep", "retire 443/,8443/,8446/,8447/,8443/old"]);
  expect(c.switched).toEqual([{ ...ts, port: 8443, redirect: [8446] }]);
  // A resume after serve was cleared reads the record, never the (now empty) rules.
  const resumed = carry({ kept: KEPT, addresses: { board: undefined as unknown as string, admin: undefined as unknown as string, served: [] } });
  await carryExposure(resumed.deps);
  expect(resumed.log).toEqual(["retire 443/,8443/,8446/,8447/,8443/old"]);
  expect(resumed.switched[0]).toEqual({ ...ts, port: 8443, redirect: [8446] });
});

test("the carry is a no-op once the core has its route, or for a mode it does not carry; a route that fails is told", async () => {
  for (const c of [carry({ current: ts }), carry({ mode: "cloudflare", current: ts }), carry({ mode: "local" }), carry({ mode: null })]) {
    await carryExposure(c.deps);
    expect(c.log).toEqual([]);
  }
  const pubCarry = carry({ mode: "public", addresses: { board: "https://203.0.113.7", admin: "https://203.0.113.7:8446", served: [] } });
  await carryExposure(pubCarry.deps);
  // Public never ran tailscale serve: nothing to retire.
  expect(pubCarry.log).toEqual(["addresses", "keep"]);
  expect(pubCarry.switched[0]).toEqual({ ...pub, redirect: [8446] });
  await expect(carryExposure(carry({ ok: false }).deps)).rejects.toThrow(/did not verify .*--exposure tailscale/);
  // An old address that does not redirect is answered to the caller (which tells the owner), not a failed carry.
  expect(await carryExposure(carry({ notes: ["the old address https://x:8446 did not answer"] }).deps)).toEqual(["the old address https://x:8446 did not answer"]);
});

const READY: Reply = { status: 200, body: "aidenhq-ready core-2026.12.20" };
function probe(replies: Record<string, Reply>): Probe & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    get: async (url) => (asked.push(url), replies[url] ?? (url.endsWith("/ready") && !url.includes(":8446") && !/ts\.net\/ready$/.test(url) ? READY : url === "http://127.0.0.1:3130/.aidenhq/live" ? { status: 200, body: "aidenhq-gate" } : url.endsWith("/api/sign-in") ? { status: 200, body: '{"login":"password"}' } : url.includes("?probe=1") ? { status: 400, body: "" } : { error: "connect ECONNREFUSED" })),
    listeners: async () => [],
    tailnet: async () => ({ name: NAME, ip: "100.64.0.7" }),
    callbacks: async () => ["/google/callback"],
    ufw: async () => ({ active: false, allows443: false }),
    sleep: async () => undefined,
    now: () => Date.now(),
  };
}

test("the route verifies the kept origin and its callbacks; an old address that does not redirect is a note, not a failed route", async () => {
  const e = withKept(ts, KEPT);
  const to = (u: string): Reply => ({ status: 308, body: "", location: `https://${NAME}:8443${u}` });
  const good = probe({ [`https://${NAME}/ready`]: to("/ready"), [`https://${NAME}:8446/ready`]: to("/ready") });
  expect(await verifyRoute(e, good, { waitMs: 0 })).toEqual({ ok: true, url: `https://${NAME}:8443`, notes: [] });
  expect(good.asked).toContain(`https://${NAME}:8443/google/callback?probe=1`);
  const dark = await verifyRoute(e, probe({ [`https://${NAME}/ready`]: { status: 308, body: "", location: "https://elsewhere.example/ready" } }), { waitMs: 0 });
  expect(dark).toEqual({ ok: true, url: `https://${NAME}:8443`, notes: [`the old address https://${NAME} answered 308 to https://elsewhere.example/ready, not a redirect to https://${NAME}:8443`, `the old address https://${NAME}:8446 did not answer (connect ECONNREFUSED)`] });
  // The kept origin itself not answering fails the route.
  const down = await verifyRoute(e, probe({ [`https://${NAME}:8443/ready`]: { error: "connect ECONNREFUSED" } }), { waitMs: 0 });
  expect(down.ok).toBe(false);
});

test("the stored exposure keeps the kept fields across a read", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-kept-"));
  const expo = exposureStore(dir);
  expo.write(withKept(ts, KEPT));
  expect(expo.read()).toEqual({ ...ts, port: 8443, redirect: [8446] });
  expect(JSON.parse(readFileSync(join(dir, "exposure.json"), "utf8")).port).toBe(8443);
});

// ---- cloudflare

const D = "example.com";
// ops/setup.sh's names: the core's own board.<domain> and signin.<domain>, with the doors' and My apps' hostnames.
const TUNNEL = "7c1f0a52-0d7e-4a0e-9d3a-5b2c8f6e1a90";
const standardTunnel = (extra = "") => `tunnel: ${TUNNEL}
credentials-file: /run/secrets/cloudflared_credentials
ingress:
  - hostname: board.${D}
    service: http://127.0.0.1:3121
  - hostname: signin.${D}
    service: http://127.0.0.1:3120
  - hostname: apps.${D}
    service: unix:/run/gate.sock
  - hostname: door.${D}
    service: unix:/run/gate.sock
${extra}  - hostname: "*.${D}"
    service: unix:/run/gate.sock
  - service: http_status:404
`;
// An owner's own names: the board at portal.<domain>, sign-in at login.other.net (outside the zone), one app shared in another zone.
const customTunnel = standardTunnel("  - hostname: shop.other.net\n    service: unix:/run/gate.sock\n  - hostname: \"*.shop.other.net\"\n    service: unix:/run/gate.sock\n")
  .replace("board.example.com", "portal.example.com").replace("signin.example.com", "login.other.net");
const cf = (o: Partial<Extract<Exposure, { mode: "cloudflare" }>> = {}): Exposure => ({ mode: "cloudflare", domain: D, ...o });

test("legacy's tunnel is read from its compiled config: the zone, the board, the sign-in listener and every name that went to the gate", () => {
  expect(legacyTunnel(standardTunnel(), D)).toEqual({ tunnel: TUNNEL, domain: D, board: `board.${D}`, admin: `signin.${D}`, hosts: [`apps.${D}`, `door.${D}`] });
  expect(legacyTunnel(customTunnel, D)).toEqual({ tunnel: TUNNEL, domain: D, board: `portal.${D}`, admin: "login.other.net", hosts: [`apps.${D}`, `door.${D}`, "shop.other.net", "*.shop.other.net"] });
  // No zone (an install from before `domain`): the core's cloudflare mode needs one, so this is told, never guessed.
  expect(() => legacyTunnel(standardTunnel().replace(`  - hostname: "*.${D}"\n    service: unix:/run/gate.sock\n`, ""), D)).toThrow(/no domain/);
  expect(() => legacyTunnel(standardTunnel().replace("http://127.0.0.1:3121", "http://127.0.0.1:9"), D)).toThrow(/no board hostname/);
});

test("a standard cloudflare install carries by its domain and credentials alone: same tunnel, same names, no kept record", async () => {
  const c = carry({ mode: "cloudflare", tunnel: standardTunnel() });
  await carryExposure(c.deps);
  expect(c.log).toEqual(["credentials", "vault cloudflared_credentials.json"]);
  expect(c.record()).toBeNull();
  expect(c.switched).toEqual([cf()]);
  expect(originOf(cf())).toBe(`https://board.${D}`);
  // A rerun with the credentials already in the core's vault (a resume, or an owner who linked the tunnel) reads legacy's vault no more.
  const again = carry({ mode: "cloudflare", tunnel: standardTunnel() });
  again.deps.vault.put("cloudflared_credentials.json", JSON.stringify({ TunnelID: TUNNEL }));
  again.log.length = 0;
  await carryExposure(again.deps);
  expect(again.log).toEqual([]);
});

test("an install with its own board and sign-in hostnames keeps them: the board's origin, a redirect from the old sign-in name, every route", async () => {
  const c = carry({ mode: "cloudflare", tunnel: customTunnel });
  await carryExposure(c.deps);
  const kept: Kept = { mode: "cloudflare", host: D, redirect: [], board: `portal.${D}`, admin: "login.other.net" };
  expect(c.record()).toEqual(kept);
  // Only the names the zone's wildcard does not cover get a tunnel rule of their own; the apps' gate names are known until the kernel's first push.
  const e = c.switched[0] as Exposure;
  expect(e).toEqual(cf({ hosts: ["*.shop.other.net", "shop.other.net"], board: `portal.${D}`, admin: "login.other.net" }));
  expect(originOf(e)).toBe(`https://portal.${D}`);
  // The tunnel routes the board's and the old sign-in name too (login.other.net is outside the zone).
  const rules = renderCloudflared(D, "7c1f0a52-0d7e-4a0e-9d3a-5b2c8f6e1a90", tunnelRoutes(e as Extract<Exposure, { mode: "cloudflare" }>));
  for (const h of ["login.other.net", "shop.other.net", `board.${D}`, `signin.${D}`, `apps.${D}`, `door.${D}`]) expect(rules).toContain(`hostname: ${h}\n`);
  // Caddy sends the board's name to the kernel, the old sign-in name to the board (task links to their task), the rest to the gate.
  const caddy = renderCaddy(e);
  expect(caddy).toContain(`@kernel host board.${D} signin.${D} portal.${D}`);
  const old = caddy.slice(caddy.indexOf("@legacy host login.other.net"));
  expect(old).toContain(`redir https://portal.${D}{uri} 308`);
  expect(old).toContain(`redir https://portal.${D}/#/t/{re.task.1} 302`);
  expect(old.indexOf("handle {\n\t\timport gate_outside")).toBeGreaterThan(old.indexOf("@legacy"));
  // A standard install's Caddyfile is the one it always had.
  expect(renderCaddy(cf())).not.toContain("@legacy");
  expect(renderCaddy(cf())).toContain(`@kernel host board.${D} signin.${D}\n`);
  // The kept names survive every later resolve: a settings push, an installer rerun, the stored exposure's own read.
  expect(withKept(cf(), kept)).toEqual(cf({ board: `portal.${D}`, admin: "login.other.net" }));
  expect(withKept(cf(), { ...kept, host: "other.org" })).toEqual(cf());
  const dir = mkdtempSync(join(tmpdir(), "ahq-kept-cf-"));
  const expo = exposureStore(dir);
  expo.write(e);
  expect(expo.read()).toEqual(e);
  // A name that is not a hostname never reaches a config file.
  expect(() => checked(cf({ board: "bad host" }))).toThrow(/board hostname/);
  expect(() => checked(cf({ board: "a.example.com", admin: "a.example.com" }))).toThrow(/must differ/);
});

test("what the carry refuses is told before anything is switched", async () => {
  // Credentials of another tunnel are never run with legacy's routes, and never overwritten.
  const other = carry({ mode: "cloudflare", tunnel: standardTunnel() });
  other.deps.vault.put("cloudflared_credentials.json", JSON.stringify({ TunnelID: "11111111-2222-3333-4444-555555555555" }));
  await expect(carryExposure(other.deps)).rejects.toThrow(/another tunnel/);
  expect(other.switched).toEqual([]);
  // An app legacy served at a name the core keeps for the board or sign-in.
  const taken = carry({ mode: "cloudflare", tunnel: customTunnel.replace("  - hostname: apps.example.com", "  - hostname: board.example.com\n    service: unix:/run/gate.sock\n  - hostname: apps.example.com") });
  await expect(carryExposure(taken.deps)).rejects.toThrow(/serves an app at board.example.com/);
  expect(taken.switched).toEqual([]);
  // Preview wildcards (`*.<shared app's host>`) are not the zone: an install without one has no domain.
  const previewsOnly = standardTunnel().replace(`  - hostname: "*.${D}"\n    service: unix:/run/gate.sock\n`, "  - hostname: shop.other.net\n    service: unix:/run/gate.sock\n  - hostname: \"*.shop.other.net\"\n    service: unix:/run/gate.sock\n");
  expect(() => legacyTunnel(previewsOnly, undefined)).toThrow(/no domain/);
  // The board at the zone's apex is a valid layout (the zone's own wildcard stays the zone).
  expect(legacyTunnel(standardTunnel().replace("board.example.com", "example.com"), D)).toMatchObject({ domain: D, board: D });
});

test("a cloudflare route that fails keeps the board on local and says how to repair it; a legacy tunnel without a zone fails before anything is written", async () => {
  await expect(carryExposure(carry({ mode: "cloudflare", tunnel: standardTunnel(), ok: false }).deps)).rejects.toThrow(/did not verify .*--exposure cloudflare --domain example.com/);
  const noZone = carry({ mode: "cloudflare", tunnel: standardTunnel().replace(`  - hostname: "*.${D}"\n    service: unix:/run/gate.sock\n`, "") });
  await expect(carryExposure(noZone.deps)).rejects.toThrow(/no domain/);
  expect(noZone.log).toEqual([]);
});

test("the cloudflare route is verified at the board's own hostname, its callbacks there, and the old sign-in name must redirect", async () => {
  const e = cf({ board: `portal.${D}`, admin: "login.other.net" });
  const to = (u: string): Reply => ({ status: 308, body: "", location: `https://portal.${D}${u}` });
  const good = probe({ "https://login.other.net/ready": to("/ready") });
  expect(await verifyRoute(e, good, { waitMs: 0 })).toEqual({ ok: true, url: `https://portal.${D}`, notes: [] });
  expect(good.asked).toContain(`https://portal.${D}/ready`);
  expect(good.asked).toContain(`https://portal.${D}/google/callback?probe=1`);
  expect(good.asked.some((u) => u.includes(`board.${D}`) || u.includes(`signin.${D}`))).toBe(false);
  const dark = await verifyRoute(e, probe({ "https://login.other.net/ready": { status: 200, body: "x" } }), { waitMs: 0 });
  expect(dark).toEqual({ ok: true, url: `https://portal.${D}`, notes: [`the old address https://login.other.net answered 200, not a redirect to https://portal.${D}`] });
  // An install with only its sign-in name changed has its callbacks at the board too (signin.<domain> may have no record).
  const adminOnly = probe({ "https://login.other.net/ready": { status: 308, body: "", location: `https://board.${D}/ready` } });
  expect(await verifyRoute(cf({ admin: "login.other.net" }), adminOnly, { waitMs: 0 })).toMatchObject({ ok: true });
  expect(adminOnly.asked).toContain(`https://board.${D}/google/callback?probe=1`);
  // The standard names are what they were.
  const std = probe({});
  expect(await verifyRoute(cf(), std, { waitMs: 0 })).toEqual({ ok: true, url: `https://board.${D}`, notes: [] });
  expect(std.asked).toContain(`https://signin.${D}/google/callback?probe=1`);
});

// ---- the tailnet apps node

const NODE: LegacyAppsNode = { name: "user-apps.tail1234.ts.net", ports: [{ port: 5001, app: "roadmap" }, { port: 5002, app: "velocity" }], state: "/data/apps-edge/state" };
const SERVE = JSON.stringify({ TCP: { "5001": { HTTPS: true }, "5002": { HTTPS: true }, "9": { HTTPS: true } }, Web: { "${TS_CERT_DOMAIN}:5001": { Handlers: { "/": { Proxy: "http://edge-roadmap:3000" } } }, "${TS_CERT_DOMAIN}:5002": { Handlers: { "/": { Proxy: "http://edge-velocity:8080" } } }, "${TS_CERT_DOMAIN}:9": { Handlers: { "/": { Proxy: "http://elsewhere:1" } } } } });

test("legacy's apps node is read from its serve config: each port and the app behind it; no node, no record", () => {
  // The state dir does not exist here, as on a legacy install that never ran the node: nothing to keep.
  expect(legacyAppsNode("https://user-apps.tail1234.ts.net", SERVE, "/nonexistent")).toBeNull();
  const dir = mkdtempSync(join(tmpdir(), "ahq-node-"));
  expect(legacyAppsNode("https://user-apps.tail1234.ts.net", SERVE.replace("edge-velocity", "edge-velocity-pr-42"), dir)?.ports).toEqual(NODE.ports.slice(0, 1));
  expect(legacyAppsNode("https://user-apps.tail1234.ts.net", SERVE, dir)).toEqual({ name: NODE.name, ports: NODE.ports, state: dir });
  expect(legacyAppsNode(undefined, SERVE, dir)).toBeNull();
  expect(legacyAppsNode("https://user-apps.tail1234.ts.net", "{}", dir)).toBeNull();
});

test("a tailnet install's old app URLs are kept: recorded, each answered by Caddy with a redirect to the app's board page, and the node started", async () => {
  const c = carry({ node: NODE, addresses: { ...OLD_LAYOUT, board: `https://${NAME}`, admin: `https://${NAME}`, served: [], apps: NODE.ports } as typeof OLD_LAYOUT });
  await carryExposure(c.deps);
  expect(c.record()).toEqual({ mode: "tailscale", host: NAME, redirect: [], apps: NODE.ports });
  expect(c.log).toContain("node user-apps.tail1234.ts.net 5001,5002");
  const e = c.switched[0] as Exposure;
  expect(e).toEqual({ ...ts, apps: NODE.ports });
  const caddy = renderCaddy(e);
  expect(caddy).toContain(`http://:3300 {\n\tredir https://${NAME}/#/apps/roadmap 302`);
  expect(caddy).toContain(`http://:3301 {\n\tredir https://${NAME}/#/apps/velocity 302`);
  const doc = JSON.parse(renderCompose(manifest(), e, { launcher: false, moduleDoor: false }).slice(HEADER.length)) as { services: Record<string, { ports?: string[] }> };
  expect(doc.services["caddy"]?.ports).toEqual(expect.arrayContaining(["127.0.0.1:3300:3300", "127.0.0.1:3301:3301"]));
  // The record survives later resolves and the stored exposure's own read.
  expect(withKept(ts, c.record())).toEqual(e);
  const expo = exposureStore(mkdtempSync(join(tmpdir(), "ahq-node-")));
  expo.write(e);
  expect(expo.read()).toEqual(e);
  // The node: the host's own tailscale package, a second userspace daemon on the carried state, each port served to its redirect site.
  expect(appsNodeUnit("/var/lib/aidenhq/apps-node")).toContain("--tun=userspace-networking --port=0 --state=/var/lib/aidenhq/apps-node/tailscaled.state");
  expect(appsServeArgs(NODE.ports)[1]).toEqual(["tailscale", "--socket", "/run/aidenhq-apps-node/tailscaled.sock", "serve", "--bg", "--https=5002", "http://127.0.0.1:3301"]);
  // Another app URL set, or a bad one, never reaches a config file.
  expect(() => checked({ ...ts, apps: [{ port: 5001, app: "a" }, { port: 5001, app: "b" }] })).toThrow();
  expect(() => checked({ ...ts, apps: [{ port: 0, app: "roadmap" }] })).toThrow(/not an app URL/);
});

test("a node that does not start is told but never leaves the board on local; an install without a node keeps nothing extra", async () => {
  const c = carry({ node: NODE, nodeFails: true, addresses: { board: `https://${NAME}`, served: [], apps: NODE.ports } as unknown as typeof OLD_LAYOUT });
  expect(await carryExposure(c.deps)).toEqual([`the old app URLs on ${NODE.name} do not redirect yet (tailscaled would not start)`]);
  expect(c.switched).toHaveLength(1);
  const none = carry({ addresses: { board: `https://${NAME}`, served: [] } as unknown as typeof OLD_LAYOUT });
  await carryExposure(none.deps);
  expect(none.record()).toBeNull();
  expect(none.log.some((l) => l.startsWith("node"))).toBe(false);
});

test("starting the node copies the carried identity once, installs the unit and serves every old port", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-node-"));
  const calls: string[] = [];
  const run: Exec = async (argv) => (calls.push(argv.join(" ")), { code: 0, out: "", err: "" });
  const copied: string[] = [];
  const copy = async (from: string, to: string) => void (copied.push(`${from} -> ${to}`), writeFileSync(to, "state"));
  const sleep = async () => undefined;
  await startAppsNode({ run, node: NODE, dir, unitDir: dir, copy, sleep });
  await startAppsNode({ run, node: NODE, dir, unitDir: dir, copy, sleep });
  // A daemon that is not up yet: the serve is retried, then succeeds.
  let up = 0;
  const late: Exec = async (argv) => (argv.includes("--https=5001") && up++ < 2 ? { code: 1, out: "", err: "no socket" } : { code: 0, out: "", err: "" });
  await startAppsNode({ run: late, node: NODE, dir, unitDir: dir, copy, sleep });
  expect(up).toBe(3);
  expect(copied).toEqual([`/data/apps-edge/state/tailscaled.state -> ${dir}/tailscaled.state`]);
  expect(readFileSync(join(dir, "aidenhq-apps-node.service"), "utf8")).toContain("RuntimeDirectory=aidenhq-apps-node");
  expect(calls.filter((c) => c.includes("--https=")).length).toBe(4);
  expect(calls[1]).toBe("systemctl enable --now aidenhq-apps-node.service");
});

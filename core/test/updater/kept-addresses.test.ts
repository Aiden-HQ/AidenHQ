import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPS_NODE_UNIT, HEADER, Paths, applyExposure, appsNodeSites, legacyAppsNode, loopbackProblem, startAppsNode, carriedAddresses, carryExposure, checked, exposureStore, keptStore, originOf, renderCaddy, renderCompose, serveOff, servedRules, withoutFront, type Served, verifyRoute, withKept, type Exec, type Exposure, type ExposureOps, type Kept, type LegacyAddresses, type LegacyAppsNode, type Probe, type Reply } from "../../src/updater/index.ts";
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
});

test("tailscale serve's status is read as one rule per mount, each turned off by its own listener and path", () => {
  const status = {
    TCP: { "443": { HTTPS: true }, "8080": { HTTP: true }, "2222": { TCPForward: "127.0.0.1:22" } },
    Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3100/" }, "/grafana": { Proxy: "http://127.0.0.1:3131" } } }, [`${NAME}:8080`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3121" } } } },
  };
  const rules = servedRules(JSON.stringify(status));
  expect(rules).toEqual([web(443, "http://127.0.0.1:3100"), web(443, "http://127.0.0.1:3131", "/grafana"), { port: 8080, listen: "http", path: "/", proxy: "http://127.0.0.1:3121" }, { port: 2222, listen: "tcp", path: "/", proxy: null }]);
  expect(rules.map(serveOff)).toEqual([["serve", "--https=443", "--set-path=/", "off"], ["serve", "--https=443", "--set-path=/grafana", "off"], ["serve", "--http=8080", "--set-path=/", "off"], ["serve", "--tcp=2222", "off"]]);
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
    expect(site).toContain(`@task path_regexp task ^/[A-Za-z0-9_-]+/issues/([A-Za-z0-9]+-[0-9]+)/?$`);
  }
  expect(caddy).toContain(`https://${NAME}:8447 {`);
  const doc = JSON.parse(renderCompose(manifest(), e, { launcher: false, moduleDoor: true }).slice(HEADER.length)) as { services: Record<string, { ports?: string[]; environment?: Record<string, string> }> };
  // The apps' door (one http host per app on the tailnet address) beside the board's ports.
  expect(doc.services["caddy"]?.ports).toEqual(["127.0.0.1:3121:3121", "127.0.0.1:3130:3130", "100.64.0.7:3130:3132", "100.64.0.7:443:443", "100.64.0.7:8447:8447", "100.64.0.7:8443:8443", "100.64.0.7:8446:8446"]);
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
  const ops: ExposureOps = { paths: { ...Paths, opt }, run, compose: ["docker", "compose"], rerender: async () => undefined, door: () => false, vault: async () => undefined };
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

test("a kept address the front door (app_front) binds is not applied; the board's port falls back to 443", () => {
  const kept = withKept(ts, KEPT);
  expect(withoutFront(kept, { address: ts.ip, port: 8443 })).toEqual({ exposure: { mode: "tailscale", name: NAME, ip: ts.ip, redirect: [8446] }, dropped: [8443] });
  expect(withoutFront(kept, { address: ts.ip, port: 8446 })).toEqual({ exposure: { mode: "tailscale", name: NAME, ip: ts.ip, port: 8443 }, dropped: [8446] });
  // Another address or a free port leaves the kept origin.
  expect(withoutFront(kept, { address: "100.64.0.8", port: 8443 }).exposure).toEqual(kept);
  expect(withoutFront(kept, { address: ts.ip, port: 8445 }).exposure).toEqual(kept);
  expect(withoutFront({ mode: "public", ip: pub.ip, redirect: [8446] }, { address: "100.64.0.7", port: 8446 })).toEqual({ exposure: { mode: "public", ip: pub.ip }, dropped: [8446] });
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
const RULES = [...OLD_LAYOUT.served, web(8443, "http://127.0.0.1:3121", "/old"), web(9000, "http://127.0.0.1:8080"), web(8447, "http://10.0.0.5:3130", "/x"), web(80, "http://127.0.0.1:3120")];
function carry(o: { current?: Exposure; mode?: string | null; kept?: Kept | null; addresses?: LegacyAddresses; ok?: boolean; notes?: string[]; front?: { address: string; port: number } | null; node?: LegacyAppsNode | null; nodeFails?: string } = {}) {
  const log: string[] = [];
  let record = o.kept ?? null;
  const switched: Exposure[] = [];
  const deps = {
    mode: o.mode === undefined ? "tailscale" : o.mode,
    current: o.current ?? ({ mode: "local", lan: false } as Exposure),
    addresses: async () => (log.push("addresses"), o.addresses ?? OLD_LAYOUT),
    resolve: async (mode: string) => (mode === "public" ? pub : ts),
    kept: { read: () => record, write: (k: Kept) => void ((record = k), log.push("keep")) },
    front: o.front ?? null,
    retire: async (pick: (r: Served) => boolean) => void log.push(`retire ${RULES.filter(pick).map((r) => `${r.port}${r.path}`).join(",")}`),
    switch: async (_p: Exposure, next: Exposure) => (log.push("switch"), switched.push(next), o.ok === false ? { ok: false as const, hop: "tailscale: did not answer", restored: true } : { ok: true as const, url: originOf(next), notes: o.notes ?? [] }),
    appsNode: async () => (o.node === undefined ? null : o.node),
    startNode: async (n: LegacyAppsNode, ip: string) => {
      log.push(`node ${n.name} ${ip}`);
      if (o.nodeFails) throw new Error(o.nodeFails);
    },
  };
  return { deps, log, switched, record: () => record };
}

test("the bridge records the addresses before touching serve, turns off only the rules Caddy takes over, and switches to the kept origin", async () => {
  const c = carry();
  await carryExposure(c.deps);
  // Grafana's 8444, the owner's 9000 and a non-legacy mount on 8447 stay; legacy's door on 8447 goes (Caddy serves the door when there is one).
  expect(c.log).toEqual(["addresses", "keep", "retire 443/,8443/,8446/,8447/,8443/old,80/", "switch"]);
  expect(c.switched).toEqual([{ ...ts, port: 8443, redirect: [8446] }]);
  // A resume after serve was cleared reads the record, never the (now empty) rules.
  const resumed = carry({ kept: KEPT, addresses: { board: undefined as unknown as string, admin: undefined as unknown as string, served: [] } });
  await carryExposure(resumed.deps);
  expect(resumed.log).toEqual(["retire 443/,8443/,8446/,8447/,8443/old,80/", "switch"]);
  expect(resumed.switched[0]).toEqual({ ...ts, port: 8443, redirect: [8446] });
});

test("a front door already on a kept port leaves that address unapplied and tells the owner", async () => {
  const c = carry({ front: { address: ts.ip, port: 8443 } });
  expect(await carryExposure(c.deps)).toEqual(["the front door uses 100.64.0.7:8443, so the board did not keep that address"]);
  // The record still names it: a front door later moved away gets the kept origin back.
  expect(c.record()).toEqual(KEPT);
  expect(c.switched).toEqual([{ mode: "tailscale", name: NAME, ip: ts.ip, redirect: [8446] }]);
  // Legacy's serve rule on the front door's port goes too.
  expect(c.log).toContain("retire 443/,8443/,8446/,8447/,8443/old,80/");
});

test("the carry is a no-op once the core has its route, or for a mode it does not carry; a route that fails is told", async () => {
  for (const c of [carry({ current: ts }), carry({ mode: "local" }), carry({ mode: null })]) {
    await carryExposure(c.deps);
    expect(c.log).toEqual([]);
  }
  const pubCarry = carry({ mode: "public", addresses: { board: "https://203.0.113.7", admin: "https://203.0.113.7:8446", served: [] } });
  await carryExposure(pubCarry.deps);
  // Public never ran tailscale serve: nothing to retire.
  expect(pubCarry.log).toEqual(["addresses", "keep", "switch"]);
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

// Legacy's tailnet apps node: two apps on their own ports, and a pull request preview (gone with its pull request).
const NODE: LegacyAppsNode = { name: "aidenhq-owner-apps.tail1234.ts.net", ports: [{ port: 8001, app: "roadmap" }, { port: 8002, app: "velocity" }], state: "/legacy/data/apps-edge/state" };
// The redirect sites each old URL is carried with: the first free ports from 3300 up, recorded so every render and the node agree.
const SITES = [{ port: 8001, app: "roadmap", site: 3300 }, { port: 8002, app: "velocity", site: 3301 }];

test("a tailnet install's old app URLs are kept: the node runs before the switch, and each port redirects to its app's door", async () => {
  const c = carry({ addresses: { ...OLD_LAYOUT, apps: NODE.ports }, node: NODE });
  expect(await carryExposure(c.deps)).toEqual([]);
  expect(c.record()).toEqual({ ...KEPT, apps: SITES });
  // Before the switch: a resume stops at the guard once the board moved, so the node is started where a rerun repeats it.
  expect(c.log.slice(-2)).toEqual([`node ${NODE.name} ${ts.ip}`, "switch"]);
  const next = c.switched[0] as Extract<Exposure, { mode: "tailscale" }>;
  expect(next.apps).toEqual(SITES);
  const caddy = renderCaddy(next);
  expect(caddy).toContain("http://:3300 {\n\tredir http://roadmap.100-64-0-7.sslip.io:3130{uri} 302\n}");
  expect(caddy).toContain("http://:3301 {\n\tredir http://velocity.100-64-0-7.sslip.io:3130{uri} 302\n}");
  // Caddy publishes each redirect site on the tailnet address, where the node (which may not reach loopback) sends it.
  const compose = renderCompose(manifest(), next, { launcher: false });
  expect(compose).toContain('"100.64.0.7:3300:3300"');
  expect(compose).toContain('"100.64.0.7:3301:3301"');
  expect(compose).not.toContain("127.0.0.1:3300");
});

test("a node that does not start is told, and the board still moves; a public install never gets one", async () => {
  const c = carry({ addresses: { ...OLD_LAYOUT, apps: NODE.ports }, node: NODE, nodeFails: "tailscaled exited" });
  expect(await carryExposure(c.deps)).toEqual(["the old app URLs do not redirect yet (tailscaled exited)"]);
  expect(c.switched).toHaveLength(1);
  const gone = carry({ addresses: { ...OLD_LAYOUT, apps: NODE.ports }, node: null });
  expect(await carryExposure(gone.deps)).toEqual(["the old app URLs do not redirect: legacy's apps node was not found"]);
  expect(carriedAddresses("public", "203.0.113.7", { board: "https://203.0.113.7", served: [], apps: NODE.ports })).toBeNull();
  // An install with nothing but the apps node still keeps a record.
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}`, served: [], apps: NODE.ports })).toEqual({ mode: "tailscale", host: NAME, redirect: [], apps: SITES });
});

test("the old app URLs survive a front door on a kept port and the stored exposure; a bad one is refused", () => {
  const e: Exposure = { ...ts, port: 8443, redirect: [8446], apps: NODE.ports };
  expect(withoutFront(e, { address: ts.ip, port: 8443 }).exposure).toEqual({ ...ts, redirect: [8446], apps: NODE.ports });
  const dir = mkdtempSync(join(tmpdir(), "ahq-kept-"));
  exposureStore(dir).write(e);
  expect(exposureStore(dir).read()).toEqual(e);
  expect(() => checked({ ...ts, apps: [{ port: 8001, app: "Bad Name" }] })).toThrow(/not an old app URL/);
  expect(() => checked({ ...ts, apps: [{ port: 8001, app: "a" }, { port: 8001, app: "b" }] })).toThrow(/listed twice/);
  // A board or redirect on what used to be the redirect range keeps its address; the sites are allocated around it.
  expect(checked({ ...ts, redirect: [3300] })).toEqual({ ...ts, redirect: [3300] });
  expect(checked({ ...ts, port: 3300, apps: [{ port: 8001, app: "a", site: 3301 }] })).toMatchObject({ port: 3300 });
  expect(() => checked({ ...ts, port: 3300, apps: [{ port: 8001, app: "a", site: 3300 }] })).toThrow(/redirect site and the board's/);
});

test("legacy's apps node is read from its serve config: apps only, previews and other upstreams left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-edge-"));
  writeFileSync(join(dir, "tailscaled.state"), "{}");
  const serve = JSON.stringify({
    TCP: { "8001": { HTTPS: true }, "8002": { HTTPS: true }, "8003": { HTTPS: true }, "8004": { HTTPS: true } },
    Web: {
      "${TS_CERT_DOMAIN}:8002": { Handlers: { "/": { Proxy: "http://edge-velocity:8080" } } },
      "${TS_CERT_DOMAIN}:8001": { Handlers: { "/": { Proxy: "http://edge-roadmap:3000" } } },
      "${TS_CERT_DOMAIN}:8003": { Handlers: { "/": { Proxy: "http://edge-roadmap-pr-12:3000" } } },
      "${TS_CERT_DOMAIN}:8004": { Handlers: { "/": { Proxy: "http://10.0.0.5:3000" } } },
    },
  });
  expect(legacyAppsNode("https://aidenhq-owner-apps.tail1234.ts.net", serve, dir)).toEqual({ ...NODE, state: dir });
  // No node: no base, no serve config, no identity, or nothing an app.
  expect(legacyAppsNode(undefined, serve, dir)).toBeNull();
  expect(legacyAppsNode("https://aidenhq-owner-apps.tail1234.ts.net", null, dir)).toBeNull();
  expect(legacyAppsNode("https://aidenhq-owner-apps.tail1234.ts.net", serve, join(dir, "missing"))).toBeNull();
  expect(legacyAppsNode("https://aidenhq-owner-apps.tail1234.ts.net", "not json", dir)).toBeNull();
});

test("the apps node starts over a copy of legacy's state, replaces the carried serve config, and retries it while it comes up", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-node-"));
  const state = join(root, "legacy-state");
  mkdirSync(join(state, "certs"), { recursive: true });
  writeFileSync(join(state, "tailscaled.state"), "identity");
  const calls: string[] = [];
  const fed: string[] = [];
  let busy = 2;
  const run: Exec = async (argv, o) => {
    calls.push(argv.join(" "));
    if (o?.stdinFile) fed.push(readFileSync(o.stdinFile, "utf8"));
    // The updater proves the host enforces the unit's loopback filter before it starts it: here it does.
    if (argv[0] === "/bin/bash") return { code: 0, out: "connected", err: "" };
    if (argv[0] === "systemd-run") return { code: 0, out: "blocked", err: "" };
    if (argv.includes("status") && busy-- > 0) return { code: 1, out: "", err: "no socket yet" };
    // The node was renamed since legacy wrote APPS_URL_BASE: its routes go on the name it has now.
    if (argv.includes("status")) return { code: 0, out: JSON.stringify({ Self: { DNSName: "renamed-apps.tail1234.ts.net." } }), err: "" };
    return { code: 0, out: "", err: "" };
  };
  const dir = join(root, "apps-node");
  await startAppsNode({ run, node: { ...NODE, state }, ip: ts.ip, dir, unitDir: root, sleep: async () => undefined });
  expect(readFileSync(join(dir, "tailscaled.state"), "utf8")).toBe("identity");
  expect(existsSync(join(dir, "certs"))).toBe(true);
  const unit = readFileSync(join(root, APPS_NODE_UNIT), "utf8");
  expect(unit).toContain(`--state=${dir}/tailscaled.state`);
  // A userspace daemon hands unserved ports to 127.0.0.1: the unit may not reach loopback.
  expect(unit).toContain("\nIPAddressDeny=localhost\n");
  const sock = "tailscale --socket /run/aidenhq-apps-node/tailscaled.sock";
  expect(calls).toEqual([
    "/bin/bash -c (exec 3<>/dev/tcp/127.0.0.1/3121) 2>/dev/null && echo connected || echo blocked",
    "systemd-run --quiet --wait --pipe --collect -p IPAddressDeny=localhost /bin/bash -c (exec 3<>/dev/tcp/127.0.0.1/3121) 2>/dev/null && echo connected || echo blocked",
    "systemctl daemon-reload",
    `systemctl enable --now ${APPS_NODE_UNIT}`,
    ...Array(3).fill(`${sock} status --json`),
    `${sock} serve set-raw`,
  ]);
  // The node's own name now (not legacy's container placeholder), each port to its redirect site on the tailnet address.
  expect(JSON.parse(fed.at(-1) ?? "")).toEqual({
    TCP: { "8001": { HTTPS: true }, "8002": { HTTPS: true } },
    Web: {
      "renamed-apps.tail1234.ts.net:8001": { Handlers: { "/": { Proxy: "http://100.64.0.7:3300" } } },
      "renamed-apps.tail1234.ts.net:8002": { Handlers: { "/": { Proxy: "http://100.64.0.7:3301" } } },
    },
  });
  // A rerun never copies over the node's own state.
  writeFileSync(join(state, "tailscaled.state"), "older");
  await startAppsNode({ run, node: { ...NODE, state }, ip: ts.ip, dir, unitDir: root, sleep: async () => undefined });
  expect(readFileSync(join(dir, "tailscaled.state"), "utf8")).toBe("identity");
});

test("a legacy board on a redirect-range port keeps it; the redirect sites are allocated around every taken address", () => {
  // 3300 was the first redirect site's port, but the range is only reserved while old app URLs exist and their sites skip taken ports.
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}:3300`, served: [] })).toEqual({ mode: "tailscale", host: NAME, port: 3300, redirect: [] });
  expect(carriedAddresses("tailscale", NAME, { board: `https://${NAME}:3300`, served: [], apps: NODE.ports })).toEqual({
    mode: "tailscale",
    host: NAME,
    port: 3300,
    redirect: [],
    apps: [{ port: 8001, app: "roadmap", site: 3301 }, { port: 8002, app: "velocity", site: 3302 }],
  });
  // The front door's own port is skipped when it is on the host's tailnet address.
  const c = carry({ addresses: { ...OLD_LAYOUT, apps: NODE.ports }, node: NODE, front: { address: ts.ip, port: 3300 } });
  return carryExposure(c.deps).then(() => {
    expect(c.record()?.apps).toEqual([{ port: 8001, app: "roadmap", site: 3301 }, { port: 8002, app: "velocity", site: 3302 }]);
    const next = c.switched[0] as Extract<Exposure, { mode: "tailscale" }>;
    expect(renderCaddy(next)).toContain("http://:3301 {\n\tredir http://roadmap.100-64-0-7.sslip.io:3130{uri} 302\n}");
    expect(renderCompose(manifest(), next, { launcher: false })).toContain('"100.64.0.7:3301:3301"');
  });
});

test("a front door on an old app URL's redirect site is refused, never taking the URL", () => {
  // The record keeps the site port, so withoutFront reports it rather than dropping the URL: config.ts and renderCompose refuse the front.
  const e: Exposure = { ...ts, apps: SITES };
  expect(withoutFront(e, { address: ts.ip, port: 3301 })).toEqual({ exposure: e, dropped: [3301] });
  expect(withoutFront(e, { address: "100.64.0.8", port: 3301 })).toEqual({ exposure: e, dropped: [] });
  expect(appsNodeSites(2, [3300, 3301, 3302])).toEqual([3303, 3304]);
});

test("the apps node is not started unless the host proves it enforces the unit's loopback block", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-node-"));
  const state = join(root, "legacy-state");
  mkdirSync(state);
  writeFileSync(join(state, "tailscaled.state"), "identity");
  const calls: string[] = [];
  const ignoresFilter: Exec = async (argv) => {
    calls.push(argv.join(" "));
    // The plain connect answers, and the filtered one does too: this host does not enforce IPAddressDeny.
    if (argv[0] === "/bin/bash" || argv[0] === "systemd-run") return { code: 0, out: "connected", err: "" };
    return { code: 0, out: "", err: "" };
  };
  await expect(startAppsNode({ run: ignoresFilter, node: { ...NODE, state }, ip: ts.ip, dir: join(root, "apps-node"), unitDir: root })).rejects.toThrow(/ignored IPAddressDeny/);
  expect(calls.some((c) => c.startsWith("systemctl enable"))).toBe(false);
  // A filter that cannot be exercised, or a loopback that does not answer, is the same refusal.
  const unsupported: Exec = async (argv) =>
    argv[0] === "/bin/bash" ? { code: 0, out: "connected", err: "" } : { code: 1, out: "", err: "Unknown assignment IPAddressDeny" };
  expect(await loopbackProblem(unsupported)).toMatch(/could not be exercised/);
  const down: Exec = async () => ({ code: 0, out: "blocked", err: "" });
  expect(await loopbackProblem(down)).toMatch(/loopback listener .* did not answer/);
});

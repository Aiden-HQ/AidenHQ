import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreManifest, Paths, untrustedImage, renderCaddy, wire, type Exposure } from "../../src/updater/index.ts";
import { h, manifest, source } from "./world.ts";

const modes: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
};
const sites = (text: string) => [...text.matchAll(/^((?:https?:\/\/)[^\s{]+) \{/gm)].map((m) => m[1]);
const block = (text: string, site: string) => text.slice(text.indexOf(`${site} {`)).split(/\n\}\n/)[0] ?? "";

test("every mode's Caddyfile: text-only compression the apps' proxies skip, a two-second grace, every site to the one kernel listener, the apps to the gate", () => {
  for (const [name, e] of Object.entries(modes)) {
    const text = renderCaddy(e);
    expect([name, text.match(/\bimport compress\b/g)?.length]).toEqual([name, 2]);
    // An allow list of text types that cannot match an event stream.
    const snippet = text.slice(text.indexOf("(compress) {"), text.indexOf("(upstream) {"));
    expect(snippet).toContain("encode zstd gzip");
    expect(snippet).not.toMatch(/event-stream|text\/\*/);
    // The board's two proxy snippets carry it; the gate's do not.
    expect(block(text, "(upstream)")).toContain("import compress");
    expect(block(text, "(outside)")).toContain("import compress");
    expect(block(text, "(gate_loop)")).not.toContain("import compress");
    expect(block(text, "(gate_outside)")).not.toContain("import compress");
    // The board's event streams never hold Caddy for Docker's kill.
    expect(text).toMatch(/^\tgrace_period 2s$/m);
    expect([name, text.startsWith("# written by aidenhq-updater; edits are replaced\n")]).toEqual([name, true]);
    expect(sites(text)).toEqual(expect.arrayContaining(["http://:3121", "http://:3130"]));
    // Four snippets, two upstreams (the kernel, and the apps gate): the loopback sites keep the updater's probe header, every
    // outside site drops it.
    expect(text.match(/reverse_proxy /g)?.length).toBe(4);
    expect(text).toContain("reverse_proxy kernel:3000");
    expect(text).toContain("reverse_proxy gate:3130");
    // The Host header is never rewritten, so the kernel dispatches the board, the sign-in names and the apps by it.
    expect(text).not.toMatch(/header_up Host|\bhost_header\b/i);
    expect(block(text, "http://:3130")).toContain("import gate_loop");
    expect(block(text, "http://:3121")).toContain("import upstream");
  }
});

test("public serves the IP, the sign-in name and the app doors, certificates by TLS-ALPN only", () => {
  const text = renderCaddy(modes.public!, true);
  expect(sites(text)).toEqual(expect.arrayContaining(["https://203.0.113.7", "https://0-signin.203-0-113-7.sslip.io", "https://*.203-0-113-7.sslip.io", "https://203.0.113.7:8447"]));
  expect(text).toContain("profile shortlived");
  expect(text).toContain("default_sni 203.0.113.7");
  // No listener on 80: every ACME issuer disables the HTTP challenge.
  expect(text.match(/disable_http_challenge/g)?.length).toBe(4);
  expect(text).toContain("ask http://gate:3130/.aidenhq/door-ask");
});

test("a value that is not an address or a name never reaches a config file", () => {
  for (const e of [{ mode: "public", ip: "10.0.0.5" }, { mode: "public", ip: "1.2.3.4\n}" }, { mode: "tailscale", name: "x y", ip: "100.64.0.1" }, { mode: "tailscale", name: "h.ts.net", ip: "300.1.1.1" }, { mode: "local", lan: true, ip: "not-an-ip" }] as Exposure[]) {
    expect(() => renderCaddy(e)).toThrow();
  }
});

test("public sends the apps to the gate and everything else to the kernel", () => {
  const pub = renderCaddy(modes.public!);
  expect(block(pub, "https://*.203-0-113-7.sslip.io")).toContain("import gate_outside");
  expect(block(pub, "https://203.0.113.7")).toContain("import outside");
  expect(block(pub, "https://0-signin.203-0-113-7.sslip.io")).toContain("import outside");
});

test("every mode's board sites answer a down kernel with Caddy's own page, JSON or plain text and Retry-After 3; the page names no update", () => {
  for (const [name, e] of Object.entries(modes)) {
    const text = renderCaddy(e);
    expect([name, block(text, "(down)")]).toEqual([name, expect.stringContaining("handle_errors 502 503 504")]);
    const snippet = block(text, "(down_reply)");
    expect(snippet).toContain("header Retry-After 3");
    expect(snippet).toContain("@json header Accept *application/json*");
    expect(snippet).toContain('"code":"unavailable"');
    expect(snippet).toContain("/ready");
    expect(snippet).toContain("90000");
    expect(snippet).toContain("prefers-color-scheme:dark");
    expect(snippet).not.toMatch(/updating/i);
    // A brace in the page would be read as a placeholder: each is escaped.
    expect(snippet).not.toMatch(/(^|[^\\])\{(?!err\.status_code\})(?!\s*$)/m);
    // The kernel's sites carry it: the loopback board site in every mode, and every outside board site.
    expect(block(text, "http://:3121")).toContain("import down");
    expect(block(text, "http://:3130")).not.toContain("import down");
  }
  expect(block(renderCaddy(modes.public!), "https://203.0.113.7")).toContain("import down");
  expect(block(renderCaddy(modes.public!), "https://0-signin.203-0-113-7.sslip.io")).toContain("import down");
  expect(block(renderCaddy(modes.tailscale!), "https://host.tailnet.ts.net")).toContain("import down");
});

const raw = (images: Record<string, string>, o: Record<string, unknown> = {}) => ({ ...manifest(), images, ...o });
const IMAGES = manifest().images;

test("an old release manifest that still names a cloudflared image parses and verifies; postgres and caddy stay required; an upstream image of any other key is untrusted", () => {
  const OLD = { ...IMAGES, cloudflared: `docker.io/cloudflare/cloudflared@sha256:${"f".repeat(64)}` };
  expect(CoreManifest.safeParse(raw(IMAGES)).success).toBe(true);
  expect(CoreManifest.safeParse(raw(OLD)).success).toBe(true);
  for (const k of ["postgres", "caddy"]) expect(CoreManifest.safeParse(raw(Object.fromEntries(Object.entries(IMAGES).filter(([n]) => n !== k)))).success).toBe(false);
  expect(untrustedImage(manifest({ images: { ...IMAGES, extra: `docker.io/evil/extra@sha256:${"f".repeat(64)}` } }))).toBe("images.extra");
  expect(untrustedImage(manifest({ images: IMAGES }))).toBeNull();
});

// The host as the settings push meets it: wire's real stores, firewall and rollback over a fake machine, in temp folders.
type Wired = NonNullable<Parameters<typeof wire>[0]>;
function machine(o: { release?: ReturnType<typeof manifest>; tailnet?: { name: string; ip: string }; ufw?: string; nft?: () => string; upFails?: () => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-wire-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  for (const p of [paths.opt, paths.secrets, paths.data]) mkdirSync(p, { recursive: true });
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(o.release ?? manifest())}\n`);
  const calls: string[] = [];
  const exec: NonNullable<Wired["exec"]> = async (argv) => {
    calls.push(argv.join(" "));
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv.includes("up") && argv.includes("--remove-orphans") && o.upFails?.()) return { code: 1, out: "", err: "port is already allocated" };
    if (argv[0] === "ufw") return ok(o.ufw ?? "Status: inactive");
    if (argv[0] === "nft" && argv[1] === "-a") return o.nft ? ok(o.nft()) : { code: 1, out: "", err: "Error: No such file or directory" };
    if (argv[0] === "ip") return ok("1.1.1.1 via 203.0.113.1 dev eth0 src 203.0.113.7\n");
    if (argv[0] === "tailscale" && o.tailnet) return ok(JSON.stringify({ Self: { DNSName: `${o.tailnet.name}.`, TailscaleIPs: [o.tailnet.ip] } }));
    if (argv[0] === "tailscale") return { code: 1, out: "", err: "not running" };
    return ok();
  };
  const w = wire({ paths, dir, source: source(), say: () => {}, exec });
  const push = (c: Record<string, unknown>) => w.api.config({ revision: "r1", auto_update: true, timezone: "UTC", exposure: undefined, foreign_enabled: [], ...c } as Parameters<typeof w.api.config>[0]);
  return { w, dir, paths, calls, push };
}

test("an app_front that is not a private address is refused before anything runs", async () => {
  const m = machine();
  for (const v of ["203.0.113.7:8445", "172.32.0.1:8445", "100.128.0.1:8445", "8.8.8.8:8445"]) {
    const r = await m.push({ app_front: v });
    expect([v, r.state, r.detail]).toEqual([v, "failed", expect.stringContaining("must be a private IPv4 address")]);
  }
  expect(m.calls).toEqual([]);
});

const HOST_LOCAL: HostState = { exposure: modes.local!, enabled: [], env: {}, services: [], door: false, front: null };
type HostState = ReturnType<ReturnType<typeof machine>["w"]["hostDeps"]["store"]["read"]>;

test("public opens 443 and the door in an active ufw only if they are closed, and leaving public removes only the rule the updater added", async () => {
  const m = machine({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  m.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: modes.public!, door: true });
  await m.w.hostDeps.up();
  expect(m.calls).toContain("ufw allow 443/tcp");
  expect(m.calls).toContain("ufw allow 8447/tcp");
  expect(existsSync(join(m.paths.opt, "ufw-443-added"))).toBe(true);
  m.w.hostDeps.store.write(HOST_LOCAL);
  await m.w.hostDeps.up();
  expect(m.calls).toContain("ufw delete allow 443/tcp");
  expect(existsSync(join(m.paths.opt, "ufw-443-added"))).toBe(false);

  // The operator's own 443 rule is left alone, going and coming; an inactive ufw needs nothing.
  const theirs = machine({ ufw: "Status: active\n443/tcp ALLOW Anywhere" });
  theirs.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: modes.public!, door: true });
  await theirs.w.hostDeps.up();
  theirs.w.hostDeps.store.write(HOST_LOCAL);
  await theirs.w.hostDeps.up();
  expect(theirs.calls.filter((c) => /^ufw (allow|delete) 443/.test(c))).toEqual([]);
  const idle = machine();
  idle.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: modes.public!, door: true });
  await idle.w.hostDeps.up();
  expect(idle.calls.filter((c) => c.startsWith("ufw allow"))).toEqual([]);
});

test("a host that kept legacy's public firewall lets the published ports through its forward chain, once, and closes them with public", async () => {
  // As `nft -a list chain` prints the table ops/vm/public-fw.sh renders: its drop catches every DNATed (Docker-published) port.
  const chain = (ours = "") => `table inet aidenhq_public {\n\tchain forward { # handle 2\n\t\ttype filter hook forward priority filter - 2; policy accept;\n${ours}\t\tiifname "eth0" ct state established,related accept # handle 15\n\t\tiifname "eth0" counter packets 28 bytes 1792 drop # handle 16\n\t}\n}\n`;
  const rule = (ports: string) => `meta l4proto tcp ct status dnat ct original proto-dst { ${ports.replace(/,/g, ", ")} } accept comment "aidenhq-updater ${ports}"`;
  let listing = chain();
  const m = machine({ nft: () => listing });
  const writes = () => m.calls.filter((c) => c.startsWith("nft ") && !c.startsWith("nft -a"));
  m.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: modes.public!, door: true });
  await m.w.hostDeps.up();
  expect(writes()).toEqual([`nft insert rule inet aidenhq_public forward ${rule("443,8447")}`]);
  // In place: a start's sync changes nothing; a port set that changed is replaced in the same transaction.
  listing = chain(`\t\t${rule("443,8447")} # handle 17\n`);
  await m.w.hostDeps.up();
  expect(writes()).toHaveLength(1);
  listing = chain(`\t\t${rule("443,8446,8447")} # handle 18\n`);
  await m.w.hostDeps.up();
  expect(writes()[1]).toBe(`nft delete rule inet aidenhq_public forward handle 18; insert rule inet aidenhq_public forward ${rule("443,8447")}`);
  m.w.hostDeps.store.write(HOST_LOCAL);
  await m.w.hostDeps.up();
  expect(writes()[2]).toBe("nft delete rule inet aidenhq_public forward handle 18");
});

test("a failed apply brings the previous state up again and stores nothing new; one that cannot even do that is undone at the next push", async () => {
  let failing = 1;
  const m = machine({ upFails: () => failing-- > 0 });
  const r = await m.push({ module_door: true });
  expect(r).toMatchObject({ revision: "r1", state: "failed", detail: expect.stringContaining("port is already allocated") });
  expect(m.calls.filter((c) => c.includes("up -d --remove-orphans"))).toHaveLength(2);
  expect(m.w.hostDeps.store.read().door).toBe(false);
  expect(m.w.cfg.read().module_door).toBe(false);
  expect(m.w.hostDeps.store.interrupted()).toBeNull();

  // Neither the new state nor the old one comes up: the marker stays, and the next push undoes it before it does anything else.
  failing = 2;
  const stuck = await m.push({ module_door: true });
  expect(stuck.state).toBe("failed");
  expect(m.w.hostDeps.store.interrupted()).toMatchObject({ next: { door: true } });
  const again = await m.push({ revision: "r3", module_door: true });
  expect(again.state).toBe("applied");
  expect(m.w.hostDeps.store.interrupted()).toBeNull();
  expect(m.w.hostDeps.store.read().door).toBe(true);
});

test("a stored exposure from a migrated install keeps its board port and drops its retired redirects and old app URLs; a kept port follows only its own host", async () => {
  const m = machine({ tailnet: { name: "h.ts.net", ip: "100.64.0.7" } });
  writeFileSync(join(m.dir, "exposure.json"), JSON.stringify({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443, redirect: [8446], apps: [{ port: 443, app: "dash", site: 3300 }] }));
  expect(m.w.expo.read()).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443 });
  // The board keeps that origin and publishes it; its plain name redirects there; the retired addresses are gone.
  m.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: m.w.expo.read() });
  await m.w.hostDeps.up();
  const caddy = readFileSync(join(m.paths.opt, "Caddyfile"), "utf8");
  expect(caddy).toContain("https://h.ts.net:8443 {");
  expect(caddy).toContain("redir https://h.ts.net:8443{uri} 308");
  expect(caddy).not.toContain("8446");

  const fresh = machine({ tailnet: { name: "h.ts.net", ip: "100.64.0.7" } });
  expect(await fresh.w.resolve("tailscale")).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" });
  writeFileSync(join(fresh.dir, "kept.json"), JSON.stringify({ mode: "tailscale", host: "h.ts.net", port: 8443, redirect: [8446], apps: [] }));
  expect(await fresh.w.resolve("tailscale")).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443 });
  const other = machine({ tailnet: { name: "other.ts.net", ip: "100.64.0.8" } });
  writeFileSync(join(other.dir, "kept.json"), JSON.stringify({ mode: "tailscale", host: "h.ts.net", port: 8443, redirect: [], apps: [] }));
  expect(await other.w.resolve("tailscale")).toEqual({ mode: "tailscale", name: "other.ts.net", ip: "100.64.0.8" });
});

test("public refuses a host with no public IPv4 address, and never serves a private or carrier-grade one", async () => {
  for (const src of ["192.168.1.9", "100.64.1.1", "10.0.0.5"]) {
    const m = machine();
    const exec = async (argv: string[]) => (argv[0] === "ip" ? { code: 0, out: `1.1.1.1 via x dev eth0 src ${src}\n`, err: "" } : { code: 1, out: "", err: "" });
    const w = wire({ paths: m.paths, dir: m.dir, source: source(), say: () => {}, exec });
    await expect(w.resolve("public")).rejects.toThrow("no public IPv4 address");
  }
  expect(await machine().w.resolve("public")).toEqual({ mode: "public", ip: "203.0.113.7" });
});

test("a later switch to the tailnet joins it with the vault's tailscale_authkey, passed through a root-only file that is then removed", async () => {
  const m = machine();
  let joined = false;
  const seen: { argv: string; key: string; mode: number }[] = [];
  const exec = async (argv: string[]) => {
    const out = argv[argv.indexOf("--out") + 1];
    if (argv.includes("secret") && out) {
      writeFileSync(out, "tskey-auth-xyz\n");
      return { code: 0, out: "", err: "" };
    }
    if (argv[0] === "sh") return { code: 0, out: "", err: "" };
    const file = argv.find((a) => a.startsWith("--auth-key=file:"))?.slice("--auth-key=file:".length) ?? "";
    if (argv[0] === "tailscale" && file) {
      seen.push({ argv: argv.join(" ").replace(file, "<file>"), key: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 });
      joined = true;
      return { code: 0, out: "", err: "" };
    }
    if (argv[0] === "tailscale" && joined) return { code: 0, out: JSON.stringify({ Self: { DNSName: "h.ts.net.", TailscaleIPs: ["100.64.0.7"] } }), err: "" };
    return { code: 1, out: "", err: "" };
  };
  const w = wire({ paths: m.paths, dir: m.dir, source: source(), say: () => {}, exec });
  expect(await w.resolve("tailscale")).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" });
  // The key is never in argv, and the file that carried it is gone.
  expect(seen).toEqual([{ argv: "tailscale up --auth-key=file:<file>", key: "tskey-auth-xyz", mode: 0o600 }]);
  expect(readdirSync(join(m.paths.run, "updater"))).toEqual([]);
  // No tailnet and no key in the vault: the switch is refused, naming the sign-in step.
  const bare = machine();
  const none = wire({ paths: bare.paths, dir: bare.dir, source: source(), say: () => {}, exec: async (argv) => (argv.includes("secret") ? { code: 3, out: "", err: "" } : { code: 1, out: "", err: "" }) });
  await expect(none.resolve("tailscale")).rejects.toThrow("is not on a tailnet");
});

test("the firewall opens monitoring's 8444 where the render published it, and closes it when public ends", async () => {
  const release = manifest({
    images: { ...manifest().images, "monitoring-grafana": `ghcr.io/aiden-hq/monitoring-grafana@sha256:${h("7")}` },
    foreign: { monitoring: { services: { grafana: { image: "monitoring-grafana", env: {}, limits: { memory: "512m", cpus: 1 } } } } },
  });
  const m = machine({ release, ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  m.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: modes.public!, enabled: ["monitoring"] });
  await m.w.hostDeps.up();
  expect(m.calls).toContain("ufw allow 8444/tcp");
  m.w.hostDeps.store.write({ ...HOST_LOCAL, enabled: ["monitoring"] });
  await m.w.hostDeps.up();
  expect(m.calls).toContain("ufw delete allow 8444/tcp");
  // Monitoring not enabled: nothing is published, nothing opened.
  const off = machine({ release, ufw: "Status: active\n" });
  off.w.hostDeps.store.write({ ...HOST_LOCAL, exposure: modes.public! });
  await off.w.hostDeps.up();
  expect(off.calls).not.toContain("ufw allow 8444/tcp");
});

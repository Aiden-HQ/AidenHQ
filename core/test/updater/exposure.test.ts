import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Held, Refused, releaseChoice, retiredMode, CoreManifest, untrustedImage, joinWithVaultKey, renderFrontCaddy, applyExposure, applyRoutes, checked, tunnelHosts, chooseDefault, exposureStore, sshTunnel, ancestorSshSession, Paths, publicIPv4Problem, recoverExposure, renderCaddy, renderCloudflared, switchExposure, syncFirewall, type Exec, type Exposure, type ExposureOps } from "../../src/updater/index.ts";
import { manifest, source } from "./world.ts";

const modes: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
  cloudflare: { mode: "cloudflare", domain: "example.test" },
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
  expect(renderFrontCaddy({ address: "100.64.0.7", port: 8445 })).toMatch(/^\tgrace_period 2s$/m);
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
  for (const e of [{ mode: "public", ip: "10.0.0.5" }, { mode: "public", ip: "1.2.3.4\n}" }, { mode: "tailscale", name: "x y", ip: "100.64.0.1" }, { mode: "tailscale", name: "h.ts.net", ip: "300.1.1.1" }, { mode: "cloudflare", domain: "a.test {" }, { mode: "cloudflare", domain: "a..test" }, { mode: "cloudflare", domain: "-a.test" }, { mode: "local", lan: true, ip: "not-an-ip" }] as Exposure[]) {
    expect(() => renderCaddy(e)).toThrow();
  }
  expect(publicIPv4Problem("100.64.1.1")).toContain("carrier-grade");
  expect(publicIPv4Problem("192.168.1.9")).toContain("private");
  expect(publicIPv4Problem("8.8.8.8")).toBeNull();
});

test("only the routes changed: cloudflared's config is rewritten and cloudflared alone is recreated", async () => {
  const w = world({ vault: { "cloudflared_credentials.json": JSON.stringify({ TunnelID: "123e4567-e89b-12d3-a456-426614174000", TunnelSecret: "s" }) } });
  await applyExposure(w.ops, modes.cloudflare!);
  w.calls.length = 0;
  await applyRoutes(w.ops, { mode: "cloudflare", domain: "example.test", hosts: ["roadmap.other.test"] });
  expect(readFileSync(join(w.opt, "cloudflared", "config.yml"), "utf8")).toContain("hostname: roadmap.other.test");
  expect(w.calls).toEqual(["docker compose up -d --force-recreate cloudflared"]);
  // Another mode has no tunnel to change.
  await applyRoutes(w.ops, modes.local!);
  expect(w.calls).toHaveLength(1);
});

function world(o: { ufw?: string; nft?: () => string; failUp?: (e: Exposure) => boolean; vault?: Record<string, string>; door?: boolean } = {}) {
  const opt = mkdtempSync(join(tmpdir(), "ahq-exp-"));
  const calls: string[] = [];
  let current: Exposure = modes.local!;
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "ufw") return { code: 0, out: o.ufw ?? "Status: inactive", err: "" };
    if (argv[0] === "nft" && argv[1] === "-a") return o.nft ? { code: 0, out: o.nft(), err: "" } : { code: 1, out: "", err: "Error: No such file or directory" };
    if (argv.includes("up") && o.failUp?.(current)) return { code: 1, out: "", err: "port is already allocated" };
    return { code: 0, out: "", err: "" };
  };
  const ops: ExposureOps = { paths: { ...Paths, opt }, run, compose: ["docker", "compose"], rerender: async (e) => void ((current = e), calls.push(`rerender ${e.mode}`)), door: () => o.door ?? true, vault: async (n) => o.vault?.[n] };
  return { opt, calls, ops };
}

test("applying public writes the Caddyfile, opens 443 in an active ufw only if it is closed, and rerenders and recreates Caddy", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await applyExposure(w.ops, modes.public!);
  expect(readFileSync(join(w.opt, "Caddyfile"), "utf8")).toContain("https://203.0.113.7");
  expect(w.calls).toEqual(["ufw status", "ufw allow 443/tcp", "ufw allow 8447/tcp", "nft -a list chain inet aidenhq_public forward", "rerender public", "docker compose up -d --remove-orphans", "docker compose up -d --force-recreate caddy"]);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(true);
  expect(existsSync(join(w.opt, "ufw-8447-added"))).toBe(true);
  // The operator's own 443 rule is left alone, and an inactive ufw needs nothing.
  const theirs = world({ ufw: "Status: active\n443/tcp ALLOW Anywhere" });
  await applyExposure(theirs.ops, modes.public!);
  expect(theirs.calls).not.toContain("ufw allow 443/tcp");
  const idle = world();
  await applyExposure(idle.ops, modes.public!);
  expect(idle.calls).not.toContain("ufw allow 443/tcp");
});

test("leaving public removes the rule the updater added, and only that one", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await applyExposure(w.ops, modes.public!);
  await applyExposure(w.ops, modes.local!);
  expect(w.calls).toContain("ufw delete allow 443/tcp");
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(false);
  const theirs = world({ ufw: "Status: active\n443/tcp ALLOW Anywhere" });
  await applyExposure(theirs.ops, modes.public!);
  await applyExposure(theirs.ops, modes.local!);
  expect(theirs.calls).not.toContain("ufw delete allow 443/tcp");
});

test("a host that kept legacy's public firewall lets the published ports through its forward chain, once, and closes them with public", async () => {
  // As `nft -a list chain` prints the table ops/vm/public-fw.sh renders: its drop catches every DNATed (Docker-published) port.
  const chain = (ours = "") => `table inet aidenhq_public {\n\tchain forward { # handle 2\n\t\ttype filter hook forward priority filter - 2; policy accept;\n${ours}\t\tiifname "eth0" ct state established,related accept # handle 15\n\t\tiifname "eth0" counter packets 28 bytes 1792 drop # handle 16\n\t}\n}\n`;
  const rule = (ports: string) => `meta l4proto tcp ct status dnat ct original proto-dst { ${ports.replace(/,/g, ", ")} } accept comment "aidenhq-updater ${ports}"`;
  let listing = chain();
  const w = world({ nft: () => listing });
  const writes = () => w.calls.filter((c) => c.startsWith("nft ") && !c.startsWith("nft -a"));
  const kept: Exposure = { mode: "public", ip: "203.0.113.7", redirect: [8446] };
  await applyExposure(w.ops, kept);
  expect(writes()).toEqual([`nft insert rule inet aidenhq_public forward ${rule("443,8446,8447")}`]);
  // In place: a start's sync changes nothing; a port set that changed is replaced in the same transaction.
  listing = chain(`\t\t${rule("443,8446,8447")} # handle 18\n`);
  await syncFirewall(w.ops, kept);
  expect(writes()).toHaveLength(1);
  await syncFirewall(w.ops, modes.public!);
  expect(writes()[1]).toBe(`nft delete rule inet aidenhq_public forward handle 18; insert rule inet aidenhq_public forward ${rule("443,8447")}`);
  await applyExposure(w.ops, modes.local!);
  expect(writes()[2]).toBe("nft delete rule inet aidenhq_public forward handle 18");
});

test("applying cloudflare reads the credentials from the vault by name and starts cloudflared", async () => {
  const missing = world();
  await expect(applyExposure(missing.ops, modes.cloudflare!)).rejects.toThrow("cloudflared_credentials.json");
  const w = world({ vault: { "cloudflared_credentials.json": JSON.stringify({ TunnelID: "123e4567-e89b-12d3-a456-426614174000", TunnelSecret: "s" }) } });
  await applyExposure(w.ops, modes.cloudflare!);
  expect(readFileSync(join(w.opt, "cloudflared", "config.yml"), "utf8")).toContain("tunnel: 123e4567-e89b-12d3-a456-426614174000");
  expect(existsSync(join(w.opt, "cloudflared", "credentials.json"))).toBe(true);
  expect(w.calls.at(-1)).toContain("caddy cloudflared");
  // The staged credential is private to the updater and the cloudflared group, and goes when another mode takes over.
  expect(statSync(join(w.opt, "cloudflared", "credentials.json")).mode & 0o777).toBe(0o640);
  await applyExposure(w.ops, modes.local!);
  expect(existsSync(join(w.opt, "cloudflared"))).toBe(false);
  // A credential with no tunnel id is refused before anything is written.
  const bad = world({ vault: { "cloudflared_credentials.json": JSON.stringify({ TunnelSecret: "s" }) } });
  await expect(applyExposure(bad.ops, modes.cloudflare!)).rejects.toThrow("no TunnelID");
  expect(existsSync(join(bad.opt, "cloudflared"))).toBe(false);
});

test("a failed switch puts the previous mode back, verifies it, and stores nothing new", async () => {
  const w = world();
  const store = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
  expect(store.read()).toEqual({ mode: "local", lan: false });
  const verified: string[] = [];
  const verify = async (e: Exposure) => (verified.push(e.mode), e.mode === "public" ? { ok: false as const, hop: "public: no certificate for 203.0.113.7 after 180 s (is 443 blocked upstream?)" } : { ok: true as const, url: "http://localhost:3121", notes: [] });
  const r = await switchExposure(w.ops, verify, store, modes.local!, modes.public!);
  expect(r).toEqual({ ok: false, hop: "public: no certificate for 203.0.113.7 after 180 s (is 443 blocked upstream?)", restored: true });
  expect(verified).toEqual(["public", "local"]);
  expect(readFileSync(join(w.opt, "Caddyfile"), "utf8")).toBe(renderCaddy(modes.local!));
  expect(store.read()).toEqual({ mode: "local", lan: false });
  const good = await switchExposure(w.ops, verify, store, modes.local!, modes.tailscale!);
  expect(good.ok).toBe(true);
  expect(store.read()).toEqual(modes.tailscale!);
});

test("a switch cut short is undone at the next start, and the marker stays until the old mode is back", async () => {
  const w = world();
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-state-"));
  const store = exposureStore(dir);
  store.write(modes.local!);
  // The updater died after it began the switch: only the marker remains.
  store.begin(modes.local!, modes.public!);
  store.write(modes.public!);
  expect(store.interrupted()).toEqual({ previous: modes.local!, next: modes.public! });
  expect(await recoverExposure(w.ops, async () => ({ ok: false, hop: "local: down" }), store)).toEqual({ undone: "public", restored: false });
  expect(store.interrupted()).not.toBeNull();
  expect(await recoverExposure(w.ops, async () => ({ ok: true, url: "x", notes: [] }), store)).toEqual({ undone: "public", restored: true });
  expect(store.interrupted()).toBeNull();
  // The stored exposure is the live one again, even if the cut came after the new one was written.
  expect(store.read()).toEqual(modes.local!);
  expect(readFileSync(join(w.opt, "Caddyfile"), "utf8")).toBe(renderCaddy(modes.local!));
  expect(await recoverExposure(w.ops, async () => ({ ok: true, url: "x", notes: [] }), store)).toBeNull();
});

test("the public and cloudflare modes send the apps to the gate and everything else to the kernel", () => {
  const pub = renderCaddy(modes.public!);
  expect(block(pub, "https://*.203-0-113-7.sslip.io")).toContain("import gate_outside");
  expect(block(pub, "https://203.0.113.7")).toContain("import outside");
  expect(block(pub, "https://0-signin.203-0-113-7.sslip.io")).toContain("import outside");
  const cf = renderCaddy(modes.cloudflare!);
  expect(cf).toContain("@boardhost host board.example.test signin.example.test");
  expect(cf).toMatch(/handle @kernel \{\s+import outside\s+\}\s+handle \{\s+import gate_outside\s+\}/);
});

test("the front door listens on any private address, a tailnet's or a private network's, and never a public one", () => {
  for (const address of ["100.64.0.7", "10.0.0.5", "172.16.3.4", "172.31.255.1", "192.168.1.20"]) expect(renderFrontCaddy({ address, port: 8445 })).toContain(`bind ${address}`);
  for (const address of ["203.0.113.7", "172.32.0.1", "100.128.0.1", "8.8.8.8"]) expect(() => renderFrontCaddy({ address, port: 8445 })).toThrow("must be a private IPv4 address");
});

test("a later switch to the tailnet joins it with the vault's tailscale_authkey, passed through a root-only file that is then removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-tskey-"));
  const seen: { argv: string; key: string; mode: number }[] = [];
  let installed = true;
  const steps: string[] = [];
  const run: Exec = async (argv) => {
    if (argv[0] === "sh") return { code: installed ? 0 : 1, out: "", err: "" };
    const file = argv.find((a) => a.startsWith("--auth-key=file:"))?.slice("--auth-key=file:".length) ?? "";
    steps.push("up");
    seen.push({ argv: argv.join(" ").replace(file, "<file>"), key: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 });
    return { code: 0, out: "", err: "" };
  };
  const install = async () => {
    steps.push("install");
    installed = true;
  };
  expect(await joinWithVaultKey({ run, vault: async (name) => (name === "tailscale_authkey" ? "tskey-auth-xyz" : undefined), dir, install })).toBe(true);
  // The key is never in argv, and a host that has Tailscale already installs nothing.
  expect(seen).toEqual([{ argv: "tailscale up --auth-key=file:<file>", key: "tskey-auth-xyz", mode: 0o600 }]);
  expect(steps).toEqual(["up"]);
  expect(readdirSync(dir)).toEqual([]);
  // A host installed with --no-tailscale gets the package first.
  installed = false;
  steps.length = 0;
  expect(await joinWithVaultKey({ run, vault: async () => "tskey-auth-xyz", dir, install })).toBe(true);
  expect(steps).toEqual(["install", "up"]);
  // No key in the vault: nothing runs, and the switch is refused as before.
  steps.length = 0;
  expect(await joinWithVaultKey({ run, vault: async () => undefined, dir, install })).toBe(false);
  expect(steps).toEqual([]);
  const failing: Exec = async (argv) => (argv[0] === "sh" ? { code: 0, out: "", err: "" } : { code: 1, out: "", err: "invalid key" });
  await expect(joinWithVaultKey({ run: failing, vault: async () => "tskey-auth-bad", dir, install })).rejects.toThrow("joining the tailnet failed: invalid key");
  expect(readdirSync(dir)).toEqual([]);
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
  const cf = block(renderCaddy(modes.cloudflare!), "http://:8080");
  expect(cf).toContain("@boardhost host board.example.test signin.example.test");
  expect(cf).toContain("import down_reply");
  expect(cf).not.toContain("import down\n");
});

// The cloudflare exposure is retired (N18): no host newly takes it, a host still on it keeps working and has a way out.
const TUNNEL_VAULT = { "cloudflared_credentials.json": JSON.stringify({ TunnelID: "123e4567-e89b-12d3-a456-426614174000", TunnelSecret: "s" }) };
const ok = async (e: Exposure) => ({ ok: true as const, url: `https://${e.mode}`, notes: [] });

test("cloudflare is refused for a host not on it, naming tailscale and public; a host on it, and the other modes, are untouched", () => {
  for (const from of [modes.local!, modes.public!, modes.tailscale!]) {
    const why = retiredMode(from, "cloudflare");
    expect(why).toContain("retired");
    expect(why).toContain("tailscale");
    expect(why).toContain("public");
  }
  expect(retiredMode(modes.cloudflare!, "cloudflare")).toBeNull();
  for (const mode of ["local", "public", "tailscale", "auto", undefined]) expect(retiredMode(modes.local!, mode)).toBeNull();
});

test("a stored cloudflare exposure and both sides of a stored switch still read, and the host says it is on a tunnel", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-state-"));
  const store = exposureStore(dir);
  expect(store.tunnel()).toBe(false);
  store.write({ mode: "cloudflare", domain: "example.test", hosts: ["a.other.test"], apps: ["a.other.test"] });
  expect(store.read()).toMatchObject({ mode: "cloudflare", domain: "example.test", hosts: ["a.other.test"] });
  expect(store.tunnel()).toBe(true);
  // An open switch off the tunnel, and one toward it: either side counts.
  store.write(modes.tailscale!);
  expect(store.tunnel()).toBe(false);
  store.begin(modes.cloudflare!, modes.tailscale!);
  expect(store.interrupted()).toEqual({ previous: modes.cloudflare!, next: modes.tailscale! });
  expect(store.tunnel()).toBe(true);
  store.begin(modes.tailscale!, modes.cloudflare!);
  expect(store.tunnel()).toBe(true);
  store.end();
  expect(store.tunnel()).toBe(false);
});

test("an interrupted switch recovers in both directions on a tunnel host, and neither it nor the firewall sync throws", async () => {
  // Toward the tunnel: the previous mode comes back and the tunnel's staging goes.
  const w = world({ vault: TUNNEL_VAULT });
  const store = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
  store.write(modes.tailscale!);
  store.begin(modes.tailscale!, modes.cloudflare!);
  expect(await recoverExposure(w.ops, ok, store)).toEqual({ undone: "cloudflare", restored: true });
  expect(store.read()).toEqual(modes.tailscale!);
  expect(store.interrupted()).toBeNull();
  expect(existsSync(join(w.opt, "cloudflared"))).toBe(false);
  // From the tunnel: the tunnel comes back, credentials from the vault.
  const back = world({ vault: TUNNEL_VAULT });
  const s2 = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
  s2.write(modes.tailscale!);
  s2.begin(modes.cloudflare!, modes.tailscale!);
  expect(await recoverExposure(back.ops, ok, s2)).toEqual({ undone: "tailscale", restored: true });
  expect(s2.read()).toEqual(modes.cloudflare!);
  expect(existsSync(join(back.opt, "cloudflared", "config.yml"))).toBe(true);
  // A tunnel whose credentials are gone does not throw at start: the marker stays and it is said as not restored.
  const gone = world();
  const s3 = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
  s3.begin(modes.cloudflare!, modes.tailscale!);
  expect(await recoverExposure(gone.ops, ok, s3)).toEqual({ undone: "tailscale", restored: false });
  expect(s3.interrupted()).not.toBeNull();
  await expect(syncFirewall(gone.ops, modes.cloudflare!)).resolves.toBeUndefined();
});

test("switching from a stored cloudflare to tailscale or public completes and removes the tunnel", async () => {
  for (const to of [modes.tailscale!, modes.public!]) {
    const w = world({ vault: TUNNEL_VAULT });
    const store = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
    await applyExposure(w.ops, modes.cloudflare!);
    store.write(modes.cloudflare!);
    expect(existsSync(join(w.opt, "cloudflared", "credentials.json"))).toBe(true);
    w.calls.length = 0;
    expect((await switchExposure(w.ops, ok, store, modes.cloudflare!, to)).ok).toBe(true);
    expect(store.read()).toEqual(to);
    expect(store.tunnel()).toBe(false);
    expect(existsSync(join(w.opt, "cloudflared"))).toBe(false);
    expect(w.calls.filter((c) => c.includes("cloudflared"))).toEqual([]);
  }
});

const raw = (images: Record<string, string>, o: Record<string, unknown> = {}) => ({ ...manifest(), images, ...o });
const IMAGES = manifest().images;
const { cloudflared: _dropped, ...WITHOUT_TUNNEL } = IMAGES;

test("a release manifest parses with or without a cloudflared pin; postgres and caddy stay required; the pin's repository is still checked", () => {
  expect(CoreManifest.safeParse(raw(IMAGES)).success).toBe(true);
  expect(CoreManifest.safeParse(raw(WITHOUT_TUNNEL)).success).toBe(true);
  for (const k of ["postgres", "caddy"]) expect(CoreManifest.safeParse(raw(Object.fromEntries(Object.entries(IMAGES).filter(([n]) => n !== k)))).success).toBe(false);
  expect(untrustedImage(manifest({ images: { ...IMAGES, cloudflared: `docker.io/evil/cloudflared@sha256:${"f".repeat(64)}` } }))).toBe("images.cloudflared");
  expect(untrustedImage(manifest({ images: IMAGES }))).toBeNull();
});

function distro(o: { tunnel: boolean; format?: number }) {
  const m = raw(o.tunnel ? IMAGES : WITHOUT_TUNNEL, o.format ? { format: o.format } : {});
  return source({ channel: { newest: m.release, stops: [] }, manifests: { [m.release]: m }, binaries: {} });
}
function choice(onTunnel: () => boolean, d: ReturnType<typeof distro>) {
  const replaced: string[] = [];
  const c = releaseChoice({ source: d, running: async () => manifest({ release: "core-2026.12.13" }), arch: "linux-amd64", tunnel: onTunnel, selfUpdate: async (release) => (replaced.push(release), Promise.reject(new Error("replaced"))) });
  return { ...c, replaced };
}

test("an update to a release without cloudflared is refused on a tunnel host (stored, or a switch open either way) before the updater replaces itself; allowed after the switch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-state-"));
  const store = exposureStore(dir);
  for (const state of ["stored", "switch-from", "switch-to"] as const) {
    store.end();
    store.write(modes.tailscale!);
    if (state === "stored") store.write(modes.cloudflare!);
    if (state === "switch-from") store.begin(modes.cloudflare!, modes.tailscale!);
    if (state === "switch-to") store.begin(modes.tailscale!, modes.cloudflare!);
    // A release in a newer format would replace the updater first: the refusal comes before that.
    for (const format of [undefined, 2]) {
      const c = choice(() => store.tunnel(), distro({ tunnel: false, ...(format ? { format } : {}) }));
      const e = await c.verified("core-2026.12.20", true).catch((x: unknown) => x);
      expect([state, format, e instanceof Held]).toEqual([state, format, true]);
      expect((e as Error).message).toContain("tailscale or public");
      expect(c.replaced).toEqual([]);
    }
    // The stable channel's pick is refused the same way, and says why instead of finding nothing.
    const c = choice(() => store.tunnel(), distro({ tunnel: false }));
    expect(await c.choose(false)).toBeNull();
    // The night check reads the refusal from `pick` and tells the owner (wire.ts `check`); it is not a silent "nothing newer".
    expect(await c.pick(false)).toMatchObject({ found: null, held: expect.any(Held) });
    await expect(c.newest()).rejects.toBeInstanceOf(Held);
  }
  // A target that still pins cloudflared is allowed on a tunnel host.
  store.end();
  store.write(modes.cloudflare!);
  expect((await choice(() => store.tunnel(), distro({ tunnel: true })).verified("core-2026.12.20")).manifest.release).toBe("core-2026.12.20");
  // After the switch the tunnel-less release is allowed.
  store.write(modes.tailscale!);
  expect((await choice(() => store.tunnel(), distro({ tunnel: false })).newest()).manifest.release).toBe("core-2026.12.20");
  await expect(choice(() => true, distro({ tunnel: false })).verified("core-2026.12.20")).rejects.toBeInstanceOf(Refused);
});

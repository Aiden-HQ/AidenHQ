import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoreManifest, untrustedImage, verifyManifest, joinWithVaultKey, originOf, withKeptPort, renderFrontCaddy, applyExposure, checked, chooseDefault, exposureStore, sshTunnel, ancestorSshSession, Paths, publicIPv4Problem, recoverExposure, renderCaddy, switchExposure, syncFirewall, type Exec, type Exposure, type ExposureOps } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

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
  for (const e of [{ mode: "public", ip: "10.0.0.5" }, { mode: "public", ip: "1.2.3.4\n}" }, { mode: "tailscale", name: "x y", ip: "100.64.0.1" }, { mode: "tailscale", name: "h.ts.net", ip: "300.1.1.1" }, { mode: "local", lan: true, ip: "not-an-ip" }] as Exposure[]) {
    expect(() => renderCaddy(e)).toThrow();
  }
  expect(publicIPv4Problem("100.64.1.1")).toContain("carrier-grade");
  expect(publicIPv4Problem("192.168.1.9")).toContain("private");
  expect(publicIPv4Problem("8.8.8.8")).toBeNull();
});

function world(o: { ufw?: string; nft?: () => string; failUp?: (e: Exposure) => boolean; door?: boolean } = {}) {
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
  const ops: ExposureOps = { paths: { ...Paths, opt }, run, compose: ["docker", "compose"], rerender: async (e) => void ((current = e), calls.push(`rerender ${e.mode}`)), door: () => o.door ?? true };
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
  await applyExposure(w.ops, modes.public!);
  expect(writes()).toEqual([`nft insert rule inet aidenhq_public forward ${rule("443,8447")}`]);
  // In place: a start's sync changes nothing; a port set that changed is replaced in the same transaction.
  listing = chain(`\t\t${rule("443,8447")} # handle 17\n`);
  await syncFirewall(w.ops, modes.public!);
  expect(writes()).toHaveLength(1);
  listing = chain(`\t\t${rule("443,8446,8447")} # handle 18\n`);
  await syncFirewall(w.ops, modes.public!);
  expect(writes()[1]).toBe(`nft delete rule inet aidenhq_public forward handle 18; insert rule inet aidenhq_public forward ${rule("443,8447")}`);
  await applyExposure(w.ops, modes.local!);
  expect(writes()[2]).toBe("nft delete rule inet aidenhq_public forward handle 18");
});

test("a stored exposure from a migrated install keeps its board port and drops its retired redirects and old app URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-state-"));
  writeFileSync(join(dir, "exposure.json"), JSON.stringify({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443, redirect: [8446], apps: [{ port: 443, app: "dash", site: 3300 }] }));
  writeFileSync(join(dir, "switch.json"), JSON.stringify({ previous: { mode: "public", ip: "203.0.113.7", redirect: [8446] }, next: { mode: "local", lan: false } }));
  const store = exposureStore(dir);
  expect(store.read()).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443 });
  expect(store.interrupted()).toEqual({ previous: { mode: "public", ip: "203.0.113.7" }, next: { mode: "local", lan: false } });
  expect(originOf(store.read())).toBe("https://h.ts.net:8443");
  // The board keeps that origin and publishes it; its plain name redirects there; the retired addresses are gone.
  const caddy = renderCaddy(store.read());
  expect(caddy).toContain("https://h.ts.net:8443 {");
  expect(caddy).toContain("redir https://h.ts.net:8443{uri} 308");
  expect(caddy).not.toContain("8446");
  expect(withKeptPort({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" }, dir)).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" });
  writeFileSync(join(dir, "kept.json"), JSON.stringify({ mode: "tailscale", host: "h.ts.net", port: 8443, redirect: [8446], apps: [] }));
  expect(withKeptPort({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" }, dir)).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443 });
  expect(withKeptPort({ mode: "tailscale", name: "other.ts.net", ip: "100.64.0.8" }, dir)).toEqual({ mode: "tailscale", name: "other.ts.net", ip: "100.64.0.8" });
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

test("public sends the apps to the gate and everything else to the kernel", () => {
  const pub = renderCaddy(modes.public!);
  expect(block(pub, "https://*.203-0-113-7.sslip.io")).toContain("import gate_outside");
  expect(block(pub, "https://203.0.113.7")).toContain("import outside");
  expect(block(pub, "https://0-signin.203-0-113-7.sslip.io")).toContain("import outside");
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
});

const raw = (images: Record<string, string>, o: Record<string, unknown> = {}) => ({ ...manifest(), images, ...o });
const IMAGES = manifest().images;

test("an old release manifest that still names a cloudflared image parses and verifies; postgres and caddy stay required; an upstream image of any other key is untrusted", () => {
  const OLD = { ...IMAGES, cloudflared: `docker.io/cloudflare/cloudflared@sha256:${"f".repeat(64)}` };
  expect(CoreManifest.safeParse(raw(IMAGES)).success).toBe(true);
  expect(CoreManifest.safeParse(raw(OLD)).success).toBe(true);
  for (const k of ["postgres", "caddy"]) expect(CoreManifest.safeParse(raw(Object.fromEntries(Object.entries(IMAGES).filter(([n]) => n !== k)))).success).toBe(false);
  // Verified end to end too: an older release (a restore on the release that made the backup) still installs.
  const full = (m: Record<string, unknown>) => verifyManifest(m, { assetSha256: "a".repeat(64), running: null, origin: "cli", review: null });
  expect(full(raw(IMAGES))).toMatchObject({ release: manifest().release });
  expect(full(raw(OLD))).toMatchObject({ release: manifest().release });
  expect(untrustedImage(manifest({ images: { ...IMAGES, extra: `docker.io/evil/extra@sha256:${"f".repeat(64)}` } }))).toBe("images.extra");
  expect(untrustedImage(manifest({ images: IMAGES }))).toBeNull();
});

test("a stored cloudflare exposure no longer parses", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-state-"));
  writeFileSync(join(dir, "exposure.json"), JSON.stringify({ mode: "cloudflare", domain: "example.test" }));
  expect(() => exposureStore(dir).read()).toThrow();
});

test("a kept board port never takes one of Caddy's own listeners", () => {
  for (const port of [3121, 3130, 3132, 8447, 8444, 80]) expect(() => checked({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port })).toThrow("board port");
  expect(checked({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443 })).toMatchObject({ port: 8443 });
});

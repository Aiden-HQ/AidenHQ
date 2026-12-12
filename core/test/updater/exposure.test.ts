import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleServiceSpec } from "../../src/kinds/index.ts";
import { CoreManifest, untrustedImage, verifyManifest, joinWithVaultKey, originOf, withKeptPort, renderFrontCaddy, applyHost, checked, chooseDefault, configStore, exposureStore, hostStore, recoverHost, sshTunnel, ancestorSshSession, Paths, publicIPv4Problem, renderCaddy, syncFirewall, type Exec, type Exposure, type ExposureOps, type HostDeps, type HostState } from "../../src/updater/index.ts";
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

function world(o: { ufw?: string; nft?: () => string; door?: boolean } = {}) {
  const opt = mkdtempSync(join(tmpdir(), "ahq-exp-"));
  const calls: string[] = [];
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "ufw") return { code: 0, out: o.ufw ?? "Status: inactive", err: "" };
    if (argv[0] === "nft" && argv[1] === "-a") return o.nft ? { code: 0, out: o.nft(), err: "" } : { code: 1, out: "", err: "Error: No such file or directory" };
    return { code: 0, out: "", err: "" };
  };
  const ops: ExposureOps = { paths: { ...Paths, opt }, run, door: () => o.door ?? true };
  return { opt, calls, ops };
}

test("public opens 443 and the door in an active ufw only if they are closed", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await syncFirewall(w.ops, modes.public!);
  expect(w.calls).toEqual(["ufw status", "ufw allow 443/tcp", "ufw allow 8447/tcp", "nft -a list chain inet aidenhq_public forward"]);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(true);
  expect(existsSync(join(w.opt, "ufw-8447-added"))).toBe(true);
  // The operator's own 443 rule is left alone, and an inactive ufw needs nothing.
  const theirs = world({ ufw: "Status: active\n443/tcp ALLOW Anywhere" });
  await syncFirewall(theirs.ops, modes.public!);
  expect(theirs.calls).not.toContain("ufw allow 443/tcp");
  const idle = world();
  await syncFirewall(idle.ops, modes.public!);
  expect(idle.calls).not.toContain("ufw allow 443/tcp");
});

test("leaving public removes the rule the updater added, and only that one", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await syncFirewall(w.ops, modes.public!);
  await syncFirewall(w.ops, modes.local!);
  expect(w.calls).toContain("ufw delete allow 443/tcp");
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(false);
  const theirs = world({ ufw: "Status: active\n443/tcp ALLOW Anywhere" });
  await syncFirewall(theirs.ops, modes.public!);
  await syncFirewall(theirs.ops, modes.local!);
  expect(theirs.calls).not.toContain("ufw delete allow 443/tcp");
});

test("a host that kept legacy's public firewall lets the published ports through its forward chain, once, and closes them with public", async () => {
  // As `nft -a list chain` prints the table ops/vm/public-fw.sh renders: its drop catches every DNATed (Docker-published) port.
  const chain = (ours = "") => `table inet aidenhq_public {\n\tchain forward { # handle 2\n\t\ttype filter hook forward priority filter - 2; policy accept;\n${ours}\t\tiifname "eth0" ct state established,related accept # handle 15\n\t\tiifname "eth0" counter packets 28 bytes 1792 drop # handle 16\n\t}\n}\n`;
  const rule = (ports: string) => `meta l4proto tcp ct status dnat ct original proto-dst { ${ports.replace(/,/g, ", ")} } accept comment "aidenhq-updater ${ports}"`;
  let listing = chain();
  const w = world({ nft: () => listing });
  const writes = () => w.calls.filter((c) => c.startsWith("nft ") && !c.startsWith("nft -a"));
  await syncFirewall(w.ops, modes.public!);
  expect(writes()).toEqual([`nft insert rule inet aidenhq_public forward ${rule("443,8447")}`]);
  // In place: a start's sync changes nothing; a port set that changed is replaced in the same transaction.
  listing = chain(`\t\t${rule("443,8447")} # handle 17\n`);
  await syncFirewall(w.ops, modes.public!);
  expect(writes()).toHaveLength(1);
  listing = chain(`\t\t${rule("443,8446,8447")} # handle 18\n`);
  await syncFirewall(w.ops, modes.public!);
  expect(writes()[1]).toBe(`nft delete rule inet aidenhq_public forward handle 18; insert rule inet aidenhq_public forward ${rule("443,8447")}`);
  await syncFirewall(w.ops, modes.local!);
  expect(writes()[2]).toBe("nft delete rule inet aidenhq_public forward handle 18");
});

test("a stored exposure from a migrated install keeps its board port and drops its retired redirects and old app URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-exp-state-"));
  writeFileSync(join(dir, "exposure.json"), JSON.stringify({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443, redirect: [8446], apps: [{ port: 443, app: "dash", site: 3300 }] }));
  const store = exposureStore(dir);
  expect(store.read()).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443 });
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

// A host as applyHost sees it: the stores on disk, and what an `up` brought up (the stored state at that moment).
function hostWorld(o: { upFails?: (s: HostState) => boolean; verifyOk?: (e: Exposure) => boolean; frontUp?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-host-"));
  const store = hostStore(dir, exposureStore(dir), configStore(dir));
  const ups: HostState[] = [];
  const verified: string[] = [];
  const deps: HostDeps = {
    store,
    up: async () => {
      const s = store.read();
      ups.push(s);
      if (o.upFails?.(s)) throw new Error("port is already allocated");
    },
    verify: async (e) => (verified.push(e.mode), o.verifyOk?.(e) ?? true ? { ok: true } : { ok: false, hop: `${e.mode}: did not answer` }),
    frontAnswers: async (f) => {
      if (o.frontUp === false) throw new Error(`nothing answers at ${f.address}:${f.port}`);
    },
  };
  return { dir, store, deps, ups, verified };
}
const svc: ModuleServiceSpec = { module: "svc", service: "echo", tier: "local", image: `docker.io/library/echo@sha256:${"a".repeat(64)}`, port: 80, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.5, pids: 256 } };
const LOCAL: HostState = { exposure: modes.local!, enabled: [], env: {}, services: [], door: false, front: null };

test("a failed apply brings the previous state up again, verifies its route, and stores nothing new", async () => {
  const w = hostWorld({ verifyOk: (e) => e.mode !== "public" });
  const next: HostState = { ...LOCAL, exposure: modes.public!, services: [svc], front: { address: "10.0.0.5", port: 8445 } };
  expect(await applyHost(w.deps, LOCAL, next)).toEqual({ ok: false, hop: "public: did not answer", restored: true });
  expect(w.ups).toEqual([next, LOCAL]);
  expect(w.verified).toEqual(["public", "local"]);
  expect(w.store.read()).toEqual(LOCAL);
  expect(w.store.interrupted()).toBeNull();
  // A good one is stored whole, and only what changed is checked.
  const good = { ...LOCAL, exposure: modes.tailscale!, services: [svc] };
  expect(await applyHost(w.deps, LOCAL, good)).toEqual({ ok: true });
  expect(w.store.read()).toEqual(good);
  expect(await applyHost(w.deps, good, { ...good, door: true })).toEqual({ ok: true });
  expect(w.verified).toEqual(["public", "local", "tailscale"]);
});

test("a front door that does not answer is taken down again; a failed rollback keeps the marker for the next start", async () => {
  const w = hostWorld({ frontUp: false });
  const r = await applyHost(w.deps, LOCAL, { ...LOCAL, front: { address: "10.0.0.5", port: 8445 } });
  expect(r).toEqual({ ok: false, hop: "the front door at 10.0.0.5:8445 did not come up: nothing answers at 10.0.0.5:8445", restored: true });
  expect(w.store.read().front).toBeNull();
  // Neither the new state nor the old one comes up: the marker stays, and the stored state is the previous one.
  const stuck = hostWorld({ upFails: () => true });
  const s = await applyHost(stuck.deps, LOCAL, { ...LOCAL, services: [svc] });
  expect(s).toEqual({ ok: false, hop: "port is already allocated; putting the previous settings back failed too (port is already allocated)", restored: false });
  expect(stuck.store.interrupted()).toMatchObject({ previous: LOCAL, next: { ...LOCAL, services: [svc] } });
  expect(stuck.store.read()).toEqual(LOCAL);
});

test("settings that fail to commit after the host state verified put the previous state back", async () => {
  const w = hostWorld();
  const next = { ...LOCAL, services: [svc] };
  const r = await applyHost(w.deps, LOCAL, next, () => {
    throw new Error("ENOSPC: no space left on device");
  });
  expect(r).toEqual({ ok: false, hop: "ENOSPC: no space left on device", restored: true });
  expect(w.ups).toEqual([next, LOCAL]);
  expect(w.store.read()).toEqual(LOCAL);
});

test("an apply cut short is undone at the next start (services and front door too), and the marker stays until the old state is back", async () => {
  const w = hostWorld({ verifyOk: () => false });
  const next: HostState = { ...LOCAL, exposure: modes.public!, services: [svc], door: true, front: { address: "10.0.0.5", port: 8445 } };
  w.store.write(LOCAL);
  // The updater died after it stored the new state: only the marker says so.
  w.store.begin(LOCAL, next);
  w.store.write(next);
  expect(await recoverHost(w.deps)).toEqual({ undone: "public", restored: false, hop: "local: did not answer" });
  expect(w.store.interrupted()).not.toBeNull();
  const ok = hostWorld();
  configStore(ok.dir).write({ ...configStore(ok.dir).read(), timezone: "UTC", revision: "r1" });
  ok.store.begin(LOCAL, next);
  ok.store.write(next);
  // It died after the push's own settings were written too: they go back with the host state.
  configStore(ok.dir).write({ ...configStore(ok.dir).read(), timezone: "Asia/Dubai", revision: "r2" });
  expect(await recoverHost(ok.deps)).toEqual({ undone: "public", restored: true });
  expect(ok.store.interrupted()).toBeNull();
  expect(ok.store.read()).toEqual(LOCAL);
  expect(configStore(ok.dir).read()).toMatchObject({ timezone: "UTC", revision: "r1" });
  expect(ok.ups).toEqual([LOCAL]);
  expect(await recoverHost(ok.deps)).toBeNull();
});

test("an exposure switch an older updater left unfinished is undone with the rest of the stored state", async () => {
  const w = hostWorld();
  w.store.write({ ...LOCAL, exposure: modes.public!, services: [svc] });
  writeFileSync(join(w.dir, "switch.json"), JSON.stringify({ previous: modes.local, next: modes.public }));
  expect(await recoverHost(w.deps)).toEqual({ undone: "public", restored: true });
  expect(w.store.read()).toEqual({ ...LOCAL, services: [svc] });
  expect(existsSync(join(w.dir, "switch.json"))).toBe(false);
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

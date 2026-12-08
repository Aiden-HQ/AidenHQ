import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderFrontCaddy, applyExposure, applyRoutes, checked, tunnelHosts, chooseDefault, exposureStore, sshTunnel, ancestorSshSession, Paths, publicIPv4Problem, recoverExposure, renderCaddy, renderCloudflared, switchExposure, syncFirewall, type Exec, type Exposure, type ExposureOps } from "../../src/updater/index.ts";

const modes: Record<string, Exposure> = {
  local: { mode: "local", lan: false },
  public: { mode: "public", ip: "203.0.113.7" },
  tailscale: { mode: "tailscale", name: "host.tailnet.ts.net", ip: "100.64.0.7" },
  cloudflare: { mode: "cloudflare", domain: "example.test" },
};
const sites = (text: string) => [...text.matchAll(/^((?:https?:\/\/)[^\s{]+) \{/gm)].map((m) => m[1]);
const block = (text: string, site: string) => text.slice(text.indexOf(`${site} {`)).split(/\n\}\n/)[0] ?? "";

test("every mode forwards every site to the one kernel listener, and keeps the two loopback sites", () => {
  for (const [name, e] of Object.entries(modes)) {
    const text = renderCaddy(e);
    expect([name, text.startsWith("# written by aidenhq-updater; edits are replaced\n")]).toEqual([name, true]);
    expect(sites(text)).toEqual(expect.arrayContaining(["http://:3121", "http://:3130"]));
    // Four snippets, two upstreams (the kernel, and the apps gate): the loopback sites keep the updater's probe header, every
    // outside site drops it.
    expect(text.match(/reverse_proxy /g)?.length).toBe(4);
    expect(text).toContain("reverse_proxy kernel:3000");
    expect(text).toContain("reverse_proxy gate:3130");
    // The Host header is never rewritten, so the kernel dispatches the board, the sign-in names and the apps by it.
    expect(text).not.toMatch(/header_up Host|\bhost_header\b/i);
  }
});

test("the front door's Caddy binds only its tailnet address and reaches only the gate, with the outside hygiene", () => {
  const text = renderFrontCaddy({ address: "100.83.83.30", port: 8445 });
  expect(sites(text)).toEqual(["http://:8445"]);
  expect(text).toContain("\tbind 100.83.83.30\n\treverse_proxy 127.0.0.1:3130 {");
  expect(text.match(/reverse_proxy /g)?.length).toBe(5);
  expect(text).toContain("header_up -X-Aidenhq-Gate");
  expect(text).toContain("header_up -X-Aidenhq-Probe");
  expect(text).toContain("auto_https off");
  expect(() => renderFrontCaddy({ address: "203.0.113.7", port: 8445 })).toThrow("tailnet");
});

test("every site drops a visitor's gate-secret header", () => {
  for (const e of Object.values(modes)) expect(renderCaddy(e)).toContain("header_up -X-Aidenhq-Gate");
});

test("local has no public listener and cloudflare opens no inbound port", () => {
  expect(sites(renderCaddy(modes.local!))).toEqual(["http://:3121", "http://:3130"]);
  expect(renderCaddy(modes.local!)).toContain("auto_https off");
  const cf = renderCaddy(modes.cloudflare!);
  expect(sites(cf).filter((s) => s?.startsWith("https://"))).toEqual([]);
  expect(cf).toContain("http://:8080");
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

test("tailscale serves the tailnet name", () => {
  expect(sites(renderCaddy(modes.tailscale!, true))).toEqual(["http://:3121", "http://:3130", "https://host.tailnet.ts.net", "https://host.tailnet.ts.net:8447"]);
  expect(sites(renderCaddy(modes.tailscale!))).toEqual(["http://:3121", "http://:3130", "https://host.tailnet.ts.net"]);
});

test("a value that is not an address or a name never reaches a config file", () => {
  for (const e of [{ mode: "public", ip: "10.0.0.5" }, { mode: "public", ip: "1.2.3.4\n}" }, { mode: "tailscale", name: "x y", ip: "100.64.0.1" }, { mode: "tailscale", name: "h.ts.net", ip: "300.1.1.1" }, { mode: "cloudflare", domain: "a.test {" }, { mode: "cloudflare", domain: "a..test" }, { mode: "cloudflare", domain: "-a.test" }, { mode: "local", lan: true, ip: "not-an-ip" }] as Exposure[]) {
    expect(() => renderCaddy(e)).toThrow();
  }
  expect(publicIPv4Problem("100.64.1.1")).toContain("carrier-grade");
  expect(publicIPv4Problem("192.168.1.9")).toContain("private");
  expect(publicIPv4Problem("8.8.8.8")).toBeNull();
});

test("cloudflared sends every public name to Caddy", () => {
  const text = renderCloudflared("example.test", "123e4567-e89b-12d3-a456-426614174000");
  for (const n of ["board", "signin", "apps", "door"]) expect(text).toContain(`hostname: ${n}.example.test`);
  expect(text).toContain('hostname: "*.example.test"');
  expect(text.trimEnd().endsWith("service: http_status:404")).toBe(true);
  expect(() => renderCloudflared("example.test", "not-an-id")).toThrow();
});

test("cloudflared routes every app and My apps hostname, whatever its zone, before the wildcard", () => {
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const text = renderCloudflared("example.test", id, ["roadmap.other.test", "apps.other.test", "a.b.example.test", "x.example.test", "apps.example.test", "roadmap.other.test"]);
  const at = (h: string) => text.indexOf(`hostname: ${h}\n`);
  // Exact rules for the other zones' names and the deeper name the one-label wildcard doesn't cover; none repeated, none for covered ones.
  for (const h of ["roadmap.other.test", "apps.other.test", "a.b.example.test"]) expect(at(h)).toBeGreaterThan(at("door.example.test"));
  for (const h of ["roadmap.other.test", "apps.other.test", "a.b.example.test"]) expect(at(h)).toBeLessThan(text.indexOf('hostname: "*.example.test"'));
  expect(text.match(/hostname: roadmap\.other\.test/g)).toHaveLength(1);
  expect(text).not.toContain("hostname: x.example.test");
  expect(text.match(/hostname: apps\.example\.test/g)).toHaveLength(1);
  expect(tunnelHosts("example.test", ["x.example.test", "z.other.test"])).toEqual(["z.other.test"]);
  for (const bad of ["Bad.Test", "a b.test", "a.test\n  - hostname: evil.test", "*.*.other.test", "x.*.other.test", "*"]) expect(() => renderCloudflared("example.test", id, [bad])).toThrow();
  expect(() => checked({ mode: "cloudflare", domain: "example.test", hosts: ["a b"] })).toThrow();
});

test("a shared app's pull request previews are one quoted wildcard rule under its host, never the domain's own", () => {
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const text = renderCloudflared("example.test", id, ["dash.example.test", "*.dash.example.test", "*.roadmap.other.test", "*.example.test"]);
  // pr-<n>.dash.example.test is two labels under the domain: the domain's own wildcard doesn't cover it.
  expect(text).toContain('  - hostname: "*.dash.example.test"\n    service: http://caddy:');
  expect(text).toContain('  - hostname: "*.roadmap.other.test"\n');
  expect(text.match(/hostname: "\*\.example\.test"/g)).toHaveLength(1);
  expect(tunnelHosts("example.test", ["*.example.test", "*.dash.example.test"])).toEqual(["*.dash.example.test"]);
  expect(checked({ mode: "cloudflare", domain: "example.test", hosts: ["*.dash.example.test"] }).mode).toBe("cloudflare");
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

test("chooseDefault picks tailscale on a tailnet, else public with a public IPv4, else local", () => {
  const tailnet = { name: "h.ts.net", ip: "100.64.0.1" };
  expect(chooseDefault({ tailnet, publicIPv4: "8.8.8.8" })).toBe("tailscale");
  expect(chooseDefault({ tailnet: null, publicIPv4: "8.8.8.8" })).toBe("public");
  expect(chooseDefault({ tailnet: null, publicIPv4: "192.168.1.5" })).toBe("local");
  expect(chooseDefault({ tailnet: null, publicIPv4: null })).toBe("local");
});

function world(o: { ufw?: string; failUp?: (e: Exposure) => boolean; vault?: Record<string, string>; door?: boolean } = {}) {
  const opt = mkdtempSync(join(tmpdir(), "ahq-exp-"));
  const calls: string[] = [];
  let current: Exposure = modes.local!;
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "ufw") return { code: 0, out: o.ufw ?? "Status: inactive", err: "" };
    if (argv.includes("up") && o.failUp?.(current)) return { code: 1, out: "", err: "port is already allocated" };
    return { code: 0, out: "", err: "" };
  };
  const ops: ExposureOps = { paths: { ...Paths, opt }, run, compose: ["docker", "compose"], rerender: async (e) => void ((current = e), calls.push(`rerender ${e.mode}`)), door: () => o.door ?? true, vault: (n) => o.vault?.[n] };
  return { opt, calls, ops };
}

test("applying public writes the Caddyfile, opens 443 in an active ufw only if it is closed, and rerenders and recreates Caddy", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await applyExposure(w.ops, modes.public!);
  expect(readFileSync(join(w.opt, "Caddyfile"), "utf8")).toContain("https://203.0.113.7");
  expect(w.calls).toEqual(["ufw status", "ufw allow 443/tcp", "ufw allow 8447/tcp", "rerender public", "docker compose up -d --remove-orphans", "docker compose up -d --force-recreate caddy"]);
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

test("8447 is opened in ufw, and routed by Caddy, only while a module door exists", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere", door: false });
  await applyExposure(w.ops, modes.public!);
  expect(w.calls).toContain("ufw allow 443/tcp");
  expect(w.calls).not.toContain("ufw allow 8447/tcp");
  expect(readFileSync(join(w.opt, "Caddyfile"), "utf8")).not.toContain("8447");
  // The door appears: the firewall follows without an exposure switch, and goes again with it.
  let door = true;
  const live: ExposureOps = { ...w.ops, door: () => door };
  await syncFirewall(live, modes.public!);
  expect(w.calls).toContain("ufw allow 8447/tcp");
  expect(existsSync(join(w.opt, "ufw-8447-added"))).toBe(true);
  door = false;
  await syncFirewall(live, modes.public!);
  expect(w.calls).toContain("ufw delete allow 8447/tcp");
  expect(existsSync(join(w.opt, "ufw-8447-added"))).toBe(false);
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

test("a failed ufw delete keeps the marker, so the next switch tries again", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await applyExposure(w.ops, modes.public!);
  const stuck: ExposureOps = { ...w.ops, run: async (argv) => (argv[1] === "delete" ? { code: 1, out: "", err: "boom" } : argv[1] === "show" ? { code: 0, out: "ufw allow 443/tcp\n", err: "" } : argv[0] === "ufw" ? { code: 0, out: "Status: active\n443/tcp ALLOW Anywhere", err: "" } : { code: 0, out: "", err: "" }) };
  await expect(applyExposure(stuck, modes.local!)).rejects.toThrow("removing the 443 rule");
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(true);
  await applyExposure(w.ops, modes.local!);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(false);
});

test("leaving public while ufw is disabled still deletes the rule ufw keeps, or keeps the marker", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await applyExposure(w.ops, modes.public!);
  const disabled = (deleteCode: number, added = "ufw allow 443/tcp\n"): ExposureOps => ({ ...w.ops, run: async (argv) => (argv[1] === "delete" ? { code: deleteCode, out: "", err: "boom" } : argv[1] === "show" ? { code: 0, out: added, err: "" } : argv[0] === "ufw" ? { code: 0, out: "Status: inactive", err: "" } : { code: 0, out: "", err: "" }) });
  await applyExposure(disabled(1), modes.local!);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(true);
  // The delete fails because the rule is already gone: nothing is left to remove, so the marker goes.
  await applyExposure(disabled(1, ""), modes.local!);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(false);
});

test("a failed ufw status leaves the marker: nothing is known of the rule", async () => {
  const w = world({ ufw: "Status: active\n22/tcp ALLOW Anywhere" });
  await applyExposure(w.ops, modes.public!);
  const blind: ExposureOps = { ...w.ops, run: async (argv) => (argv[0] === "ufw" ? { code: 1, out: "", err: "ERROR: you need to be root" } : { code: 0, out: "", err: "" }) };
  await applyExposure(blind, modes.local!);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(true);
  await applyExposure(w.ops, modes.local!);
  expect(existsSync(join(w.opt, "ufw-443-added"))).toBe(false);
});

test("a host with no ufw and no tailscale reads as inactive, not as a crash", async () => {
  const { exec } = await import("../../src/updater/index.ts");
  const r = await exec(["/nonexistent/aidenhq-test-binary"]);
  expect(r.code).toBe(127);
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

test("a switch whose apply throws also restores, and says when the old mode would not come back", async () => {
  const w = world({ failUp: () => true });
  const store = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
  const r = await switchExposure(w.ops, async () => ({ ok: true, url: "x", notes: [] }), store, modes.local!, modes.public!);
  expect(r.ok).toBe(false);
  expect(!r.ok && r.hop).toContain("putting local back failed too");
  expect(!r.ok && r.restored).toBe(false);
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

test("no explicit site under the sslip wildcard is left to its on-demand certificate", () => {
  const text = renderCaddy(modes.public!);
  const suffix = ".203-0-113-7.sslip.io";
  const covered = sites(text)
    .map((s) => (s ?? "").replace(/^https?:\/\//, ""))
    .filter((h) => h.endsWith(suffix) && !h.startsWith("*") && !h.slice(0, -suffix.length).includes("."));
  // The sign-in host keeps its registered name, so it must be in the list rather than renamed out of the wildcard.
  expect(covered).toContain("0-signin.203-0-113-7.sslip.io");
  for (const h of covered) expect([h, block(text, `https://${h}`).includes("tls force_automate")]).toEqual([h, true]);
  // The IP site and the wildcard are what they were: plain automation and on-demand, never forced.
  expect(block(text, "https://203.0.113.7")).toContain("\ttls {\n\t\tissuer acme {");
  expect(block(text, "https://*.203-0-113-7.sslip.io")).toContain("\ttls {\n\t\ton_demand\n");
  expect(text.match(/tls force_automate/g)).toHaveLength(1);
});

test("a completed switch leaves no marker", async () => {
  const w = world();
  const store = exposureStore(mkdtempSync(join(tmpdir(), "ahq-exp-state-")));
  await switchExposure(w.ops, async () => ({ ok: true, url: "x", notes: [] }), store, modes.local!, modes.tailscale!);
  expect(store.interrupted()).toBeNull();
});

test("the apps go to the gate and everything else to the kernel, in every mode", () => {
  for (const e of Object.values(modes)) expect(block(renderCaddy(e), "http://:3130")).toContain("import gate_loop");
  for (const e of Object.values(modes)) expect(block(renderCaddy(e), "http://:3121")).toContain("import upstream");
  const pub = renderCaddy(modes.public!);
  expect(block(pub, "https://*.203-0-113-7.sslip.io")).toContain("import gate_outside");
  expect(block(pub, "https://203.0.113.7")).toContain("import outside");
  expect(block(pub, "https://0-signin.203-0-113-7.sslip.io")).toContain("import outside");
  const cf = renderCaddy(modes.cloudflare!);
  expect(cf).toContain("@kernel host board.example.test signin.example.test");
  expect(cf).toMatch(/handle @kernel \{\s+import outside\s+\}\s+handle \{\s+import gate_outside\s+\}/);
});

test("the printed tunnel names an address a laptop can reach: the operator's public session address, else the public IPv4, else the hostname", () => {
  const base = { user: "me", publicIPv4: "203.0.113.7", hostname: "box.example" };
  expect(sshTunnel({ ...base, sshConnection: "198.51.100.2 51000 198.51.100.9 2222" })).toBe("ssh -N -p 2222 -L 3121:localhost:3121 me@198.51.100.9");
  expect(sshTunnel({ ...base, sshConnection: "198.51.100.2 51000 2001:db8::5 22" })).toBe("ssh -N -L 3121:localhost:3121 me@2001:db8::5");
  // A private or loopback session address (a jump host, NAT) is one the laptop may not share: the public address instead, on 22.
  expect(sshTunnel({ ...base, sshConnection: "10.0.0.2 51000 10.0.0.9 2222" })).toBe("ssh -N -L 3121:localhost:3121 me@203.0.113.7");
  expect(sshTunnel({ ...base, sshConnection: "::1 51000 fd00::9 22" })).toBe("ssh -N -L 3121:localhost:3121 me@203.0.113.7");
  expect(sshTunnel({ ...base, sshConnection: undefined })).toBe("ssh -N -L 3121:localhost:3121 me@203.0.113.7");
  // No public address at all: the private one the operator's session reached (same LAN or VPN), with its port; else the hostname.
  expect(sshTunnel({ ...base, publicIPv4: null, sshConnection: "10.0.0.2 51000 10.0.0.9 2222" })).toBe("ssh -N -p 2222 -L 3121:localhost:3121 me@10.0.0.9");
  expect(sshTunnel({ ...base, publicIPv4: null, sshConnection: "::1 51000 ::1 22" })).toBe("ssh -N -L 3121:localhost:3121 me@box.example");
  expect(sshTunnel({ ...base, publicIPv4: null })).toBe("ssh -N -L 3121:localhost:3121 me@box.example");
  // Anything but an IP address and a port number in the session is never printed into the command.
  expect(sshTunnel({ ...base, publicIPv4: null, sshConnection: "1.2.3.4 1 a:$(touch x) 22" })).toBe("ssh -N -L 3121:localhost:3121 me@box.example");
  expect(sshTunnel({ ...base, sshConnection: "1.2.3.4 1 198.51.100.9 22;id" })).toBe("ssh -N -L 3121:localhost:3121 me@198.51.100.9");
});

test("a direct `sudo aidenhq-updater link` finds the operator's SSH session on its nearest ancestor that has one", () => {
  const proc: Record<string, string> = {
    "/proc/900/environ": "SUDO_USER=me\0PATH=/usr/bin\0",
    "/proc/900/stat": "900 (sudo) S 850 900 850 0",
    "/proc/850/environ": "HOME=/home/me\0",
    "/proc/850/stat": "850 (my (odd) shell) S 800 850 800 0",
    "/proc/800/environ": "SSH_CONNECTION=198.51.100.2 51000 203.0.113.9 2222\0USER=me\0",
  };
  const read = (p: string) => proc[p] ?? null;
  expect(ancestorSshSession(900, read)).toBe("198.51.100.2 51000 203.0.113.9 2222");
  // No session anywhere up the chain (a console login, a cron job): none, and the tunnel falls back to the host's own address.
  expect(ancestorSshSession(850, (p) => (p.endsWith("environ") ? "" : (proc[p] ?? null)))).toBeUndefined();
  expect(ancestorSshSession(1, read)).toBeUndefined();
});

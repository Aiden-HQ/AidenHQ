// Exposure (plan p7 Task 4): how the install is reached, the Caddy config for each mode, and applying a change. Every host change
// goes through the updater: the kernel only asks for a mode through the socket's `config` verb. The modes here are `local`,
// `public`, `tailscale` and `cloudflare` (`gateway` runs on the hosted platform, which has no updater); the tailnet is optional,
// and no mode depends on a hosted service.
import { chmodSync, chownSync, existsSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { Paths, type Exposure } from "./compose.ts";
import { writeWhole, type Exec } from "./host.ts";

export type { Exposure } from "./compose.ts";

const dashes = (ip: string) => ip.replaceAll(".", "-");
/** The name a vendor that refuses an IP as its redirect host returns to: `0-signin.<ip-dashes>.sslip.io`. */
export const signinHost = (ip: string) => `0-signin.${dashes(ip)}.sslip.io`;
const KERNEL = "kernel:3000";
// The apps gate is its own official container: app and door hosts, the loopback 3130 and the certificate question go to it.
const GATE = "gate:3130";
const CLOUDFLARE_PORT = 8080;

// A DNS name: dot-separated labels of 1 to 63 letters, digits and inner hyphens, 253 characters at most.
const isHostname = (h: string) => h.length <= 253 && h.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
const HOST = { test: isHostname };
const bad = (what: string, v: string) => new Error(`${what} ${JSON.stringify(v)} is not valid`);

/** The reason an address is not a public unicast IPv4 (private, carrier-grade NAT, loopback, multicast), or null. */
export function publicIPv4Problem(ip: string): string | null {
  if (!isIPv4(ip)) return `${ip} is not an IPv4 address`;
  const [a = 0, b = 0] = ip.split(".").map(Number);
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return `${ip} is a private address: the host is behind NAT`;
  if (a === 100 && b >= 64 && b <= 127) return `${ip} is a carrier-grade NAT address`;
  if (a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224) return `${ip} is not a public unicast address`;
  return null;
}

// Nothing a name or an address carries reaches a config file unchecked.
function checked(e: Exposure): Exposure {
  if (e.mode === "public") {
    const p = publicIPv4Problem(e.ip);
    if (p) throw new Error(p);
  }
  if (e.mode === "tailscale") {
    if (!HOST.test(e.name)) throw bad("tailnet name", e.name);
    if (!isIPv4(e.ip)) throw bad("tailnet address", e.ip);
  }
  if (e.mode === "local" && e.lan && !isIPv4(e.ip)) throw bad("LAN address", e.ip);
  if (e.mode === "cloudflare" && !HOST.test(e.domain)) throw bad("domain", e.domain);
  return e;
}

const GLOBAL = `{
	admin off
	persist_config off
	auto_https disable_redirects
	servers {
		protocols h1 h2
		timeouts {
			read_header 10s
			read_body 60s
			idle 2m
		}
		max_header_size 64KB
	}
}
# What reaches the kernel carries no forwarding claim of its own: Caddy names the scheme once.
(strip) {
	header_up -Forwarded
	header_up -X-Real-IP
	header_up -X-Forwarded-Port
	header_up -X-Forwarded-Server
	header_up -X-Forwarded-Prefix
	header_up -Tailscale-User-Login
	header_up -Tailscale-User-Name
	header_up -Tailscale-User-Profile-Pic
	# Only the gate and the kernel share the gate secret: a visitor's copy of this header is never passed on.
	header_up -X-Aidenhq-Gate
}
(upstream) {
	reverse_proxy ${KERNEL} {
		import strip
		header_up X-Forwarded-Proto {scheme}
	}
}
# From outside (a public name, the tailnet, the tunnel) the probe header is dropped; the loopback sites keep it, for the updater.
(outside) {
	reverse_proxy ${KERNEL} {
		import strip
		header_up -X-Aidenhq-Probe
		header_up X-Forwarded-Proto {scheme}
	}
}
# The apps gate: the same hygiene as the kernel's snippets; from outside the probe header is dropped here too.
(gate_loop) {
	reverse_proxy ${GATE} {
		import strip
		header_up X-Forwarded-Proto {scheme}
	}
}
(gate_outside) {
	reverse_proxy ${GATE} {
		import strip
		header_up -X-Aidenhq-Probe
		header_up X-Forwarded-Proto {scheme}
	}
}
(response) {
	header {
		Strict-Transport-Security "max-age=86400"
		X-Content-Type-Options nosniff
		-Server
		-Via
	}
	header >Referrer-Policy no-referrer
}
`;

// The loopback sites every mode keeps: 3121 is the board and the sign-in callbacks (the kernel), 3130 the apps (the gate).
const LOOPBACK = `http://:3121 {
	import upstream
}
http://:3130 {
	import gate_loop
}
`;

const HEAD = "# written by aidenhq-updater; edits are replaced\n";
const off = (global: string) => global.replace("auto_https disable_redirects", "auto_https off");

/** The Caddyfile for one mode. Every site forwards to the one kernel listener with the Host header kept. */
export function renderCaddy(e: Exposure): string {
  checked(e);
  switch (e.mode) {
    case "local":
      return `${HEAD}${off(GLOBAL)}${LOOPBACK}`;
    case "public": {
      const tls = `	tls {
		issuer acme {
			profile shortlived
			disable_http_challenge
		}
	}
`;
      const global = GLOBAL.replace("	servers {", `	default_sni ${e.ip}\n	on_demand_tls {\n		ask http://${GATE}/.aidenhq/door-ask\n	}\n	servers {`);
      // An app's door is one label under the sslip name; its certificate is ordered at the first handshake, only if the kernel says an app lives there.
      return `${HEAD}${global}${LOOPBACK}https://${e.ip} {
${tls}	import outside
	import response
}
https://${signinHost(e.ip)} {
${tls}	import outside
	import response
	header Cache-Control no-store
}
https://*.${dashes(e.ip)}.sslip.io {
	tls {
		on_demand
		issuer acme {
			disable_http_challenge
		}
	}
	import gate_outside
	import response
}
`;
    }
    case "tailscale":
      // Caddy takes a `*.ts.net` certificate from the mounted tailscaled socket by itself.
      return `${HEAD}${GLOBAL}${LOOPBACK}https://${e.name} {
	import outside
	import response
}
`;
    case "cloudflare":
      // The tunnel reaches Caddy over the compose network: no inbound port, and the Host the visitor used is what the upstream sees.
      // The board and sign-in names go to the kernel; apps, doors and every other name under the domain go to the gate.
      return `${HEAD}${off(GLOBAL)}${LOOPBACK}http://:${CLOUDFLARE_PORT} {
	@kernel host board.${e.domain} signin.${e.domain}
	handle @kernel {
		import outside
	}
	handle {
		import gate_outside
	}
	import response
}
`;
  }
}

/** cloudflared's config for a domain: every public name goes to Caddy. The tunnel id comes from the credentials the owner linked. */
export function renderCloudflared(domain: string, tunnelId: string): string {
  if (!HOST.test(domain)) throw bad("domain", domain);
  if (!/^[0-9a-f-]{36}$/.test(tunnelId)) throw bad("tunnel id", tunnelId);
  const rule = (hostname: string) => `  - hostname: ${hostname}\n    service: http://caddy:${CLOUDFLARE_PORT}\n`;
  return [
    `tunnel: ${tunnelId}`,
    "credentials-file: /etc/cloudflared/credentials.json",
    "ingress:",
    ...["board", "signin", "apps", "door"].map((n) => rule(`${n}.${domain}`).trimEnd()),
    rule(`"*.${domain}"`).trimEnd(),
    "  - service: http_status:404",
    "",
  ].join("\n");
}

export type HostFacts = { tailnet: { name: string; ip: string } | null; publicIPv4: string | null };
/** tailscale on a tailnet, else public with a public IPv4, else local. */
export function chooseDefault(f: HostFacts): Exposure["mode"] {
  if (f.tailnet) return "tailscale";
  if (f.publicIPv4 && publicIPv4Problem(f.publicIPv4) === null) return "public";
  return "local";
}

const Stored = z.union([
  z.object({ mode: z.literal("local"), lan: z.literal(false) }),
  z.object({ mode: z.literal("local"), lan: z.literal(true), ip: z.string() }),
  z.object({ mode: z.literal("public"), ip: z.string() }),
  z.object({ mode: z.literal("tailscale"), name: z.string(), ip: z.string() }),
  z.object({ mode: z.literal("cloudflare"), domain: z.string() }),
]);

const Switching = z.object({ previous: Stored, next: Stored });

/** The exposure the install runs, in `<updater dir>/exposure.json`; absent is local. `switch.json` records a switch in progress
 * (what was running, what was being applied), so one the updater died in the middle of is put back at its next start. */
export function exposureStore(dir: string) {
  const file = join(dir, "exposure.json");
  const marker = join(dir, "switch.json");
  const readFile = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
      throw e;
    }
  };
  return {
    read(): Exposure {
      const text = readFile(file);
      return text === null ? { mode: "local", lan: false } : checked(Stored.parse(JSON.parse(text)));
    },
    write(e: Exposure) {
      writeWhole(file, `${JSON.stringify(checked(e), null, 2)}\n`, 0o600);
    },
    begin(previous: Exposure, next: Exposure) {
      writeWhole(marker, `${JSON.stringify({ previous: checked(previous), next: checked(next) }, null, 2)}\n`, 0o600);
    },
    end() {
      rmSync(marker, { force: true });
    },
    interrupted(): { previous: Exposure; next: Exposure } | null {
      const text = readFile(marker);
      if (text === null) return null;
      const m = Switching.parse(JSON.parse(text));
      return { previous: checked(m.previous), next: checked(m.next) };
    },
  };
}

/** What applying an exposure touches. `rerender` writes the compose file for the running release and the new ports. */
export type ExposureOps = {
  paths?: Paths;
  run: Exec;
  compose: string[];
  rerender(e: Exposure): Promise<void>;
  /** A vault secret by name (the cloudflared credentials). */
  vault(name: string): string | undefined;
};

const CLOUDFLARED_UID = 65532;
// The updater is root in production; as anyone else (a test) the credentials stay with their writer.
const asCloudflared = (path: string) => {
  if (process.getuid?.() === 0) chownSync(path, 0, CLOUDFLARED_UID);
};

/** The Caddy config, cloudflared's, the firewall's 443 and the containers for `e`. Throws on the first failure. */
export async function applyExposure(ops: ExposureOps, e: Exposure): Promise<void> {
  checked(e);
  const paths = ops.paths ?? Paths;
  const ok = async (argv: string[], what: string) => {
    const r = await ops.run(argv);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
    return r;
  };
  const dir = join(paths.opt, "cloudflared");
  // Everything is checked before anything is written: a bad credential never leaves a copy behind.
  let tunnel: { creds: string; id: string } | undefined;
  if (e.mode === "cloudflare") {
    const creds = ops.vault("cloudflared_credentials.json");
    if (!creds) throw new Error("cloudflare: the vault has no cloudflared_credentials.json (link the tunnel first)");
    const id = z.object({ TunnelID: z.string() }).safeParse(JSON.parse(creds));
    if (!id.success) throw new Error("cloudflare: cloudflared_credentials.json carries no TunnelID");
    renderCloudflared(e.domain, id.data.TunnelID);
    tunnel = { creds, id: id.data.TunnelID };
  }
  writeWhole(join(paths.opt, "Caddyfile"), renderCaddy(e));
  if (e.mode === "cloudflare" && tunnel) {
    // The credential is readable by the updater and the cloudflared runtime's group only.
    writeWhole(join(dir, "credentials.json"), tunnel.creds, 0o640);
    writeWhole(join(dir, "config.yml"), renderCloudflared(e.domain, tunnel.id), 0o640);
    chmodSync(dir, 0o750);
    for (const f of [dir, join(dir, "credentials.json"), join(dir, "config.yml")]) asCloudflared(f);
  } else if (existsSync(dir)) {
    // Another mode: the staged tunnel credential goes.
    rmSync(dir, { recursive: true, force: true });
  }
  await firewall(ops, paths, e);
  await ops.rerender(e);
  // The kernel's board origin is part of its environment: compose recreates it only when the new mode changed that. Caddy reads its
  // file once (admin is off), so it is always recreated: that is its reload.
  await ok([...ops.compose, "up", "-d", "--remove-orphans"], "applying the new compose file");
  await ok([...ops.compose, "up", "-d", "--force-recreate", "caddy", ...(e.mode === "cloudflare" ? ["cloudflared"] : [])], "starting Caddy");
}

// 443 is opened in an active ufw only for public mode, and only by the updater: a marker records a rule it added, so leaving public
// mode removes exactly that rule and never an operator's own. A host without ufw needs nothing.
async function firewall(ops: ExposureOps, paths: Paths, e: Exposure): Promise<void> {
  const marker = join(paths.opt, "ufw-443-added");
  const status = await ops.run(["ufw", "status"]);
  const active = status.code === 0 && /^Status: active/m.test(status.out);
  if (e.mode === "public") {
    if (!active) return;
    if (/^443(\/tcp)?\s+ALLOW/m.test(status.out)) return;
    const r = await ops.run(["ufw", "allow", "443/tcp"]);
    if (r.code !== 0) throw new Error(`allowing 443 in ufw failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
    writeWhole(marker, "443/tcp\n", 0o600);
    return;
  }
  if (existsSync(marker)) {
    if (active) {
      const r = await ops.run(["ufw", "delete", "allow", "443/tcp"]);
      // The marker stays until the rule is gone (or was never there), so a failed delete is tried again at the next switch.
      if (r.code !== 0 && /^443(\/tcp)?\s+ALLOW/m.test((await ops.run(["ufw", "status"])).out)) throw new Error(`removing the 443 rule from ufw failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
    }
    rmSync(marker, { force: true });
  }
}

export type Switch = { ok: true; url: string; notes: string[] } | { ok: false; hop: string; restored: boolean };

/** Applies `next` and verifies its route. A failure puts `previous` back and verifies that too (the caller alerts with the hop);
 * the stored exposure is `next` only after its route verified. */
export async function switchExposure(
  ops: ExposureOps,
  verify: (e: Exposure) => Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>,
  store: ReturnType<typeof exposureStore>,
  previous: Exposure,
  next: Exposure,
): Promise<Switch> {
  let hop: string;
  store.begin(previous, next);
  try {
    await applyExposure(ops, next);
    const r = await verify(next);
    if (r.ok) {
      store.write(next);
      store.end();
      return r;
    }
    hop = r.hop;
  } catch (e) {
    hop = e instanceof Error ? e.message : String(e);
  }
  let restored = false;
  try {
    await applyExposure(ops, previous);
    restored = (await verify(previous)).ok;
  } catch (e) {
    // The previous mode would not come back either: the caller's alert says so and the installer rerun repairs access.
    hop = `${hop}; putting ${previous.mode} back failed too (${e instanceof Error ? e.message : String(e)})`;
  }
  // The marker stays when the old mode did not come back, so the next start tries again.
  if (restored) {
    store.write(previous);
    store.end();
  }
  return { ok: false, hop, restored };
}

/** At the updater's start: a switch it died in the middle of is undone (the previous mode applied and verified), because the new
 * mode never verified. Returns what happened, for an alert; null when nothing was interrupted. */
export async function recoverExposure(
  ops: ExposureOps,
  verify: (e: Exposure) => Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>,
  store: ReturnType<typeof exposureStore>,
): Promise<{ undone: Exposure["mode"]; restored: boolean } | null> {
  const cut = store.interrupted();
  if (!cut) return null;
  let restored = false;
  try {
    await applyExposure(ops, cut.previous);
    restored = (await verify(cut.previous)).ok;
  } catch {
    // ignore: the marker stays, and the next start tries again
  }
  if (restored) {
    // The stored exposure is the one now live, whether or not the cut came after it was written.
    store.write(cut.previous);
    store.end();
  }
  return { undone: cut.next.mode, restored };
}

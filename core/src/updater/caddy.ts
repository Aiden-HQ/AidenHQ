// The Caddyfile and cloudflared config for each exposure mode (plan p7 Task 4), and the checks nothing a name or an address carries
// passes without. A leaf both the host's render and the exposure switch use.
import { isIPv4 } from "node:net";
import { APPS_NODE_MAX, DOOR_PORT, appOriginOf, appSitePort, originOf, redirectPorts, type AppPort, type Exposure, type Front } from "./compose.ts";
import { TRUSTED_WEB, appOwns, type TrustedWeb } from "./trusted-web.ts";

const dashes = (ip: string) => ip.replaceAll(".", "-");
/** The name a vendor that refuses an IP as its redirect host returns to: `0-signin.<ip-dashes>.sslip.io`. */
export const signinHost = (ip: string) => `0-signin.${dashes(ip)}.sslip.io`;
export const KERNEL = "kernel:3000";
// The apps gate is its own official container: app and door hosts, the loopback 3130 and the certificate question go to it.
export const GATE = "gate:3130";
const CLOUDFLARE_PORT = 8080;

// A DNS name: dot-separated labels of 1 to 63 letters, digits and inner hyphens, 253 characters at most.
const isHostname = (h: string) => h.length <= 253 && h.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
const HOST = { test: isHostname };
// An app hostname the tunnel routes: a DNS name, or `*.<name>` for a shared app's pull request previews (one label under it).
const APP_HOST = { test: (h: string) => isHostname(h.startsWith("*.") ? h.slice(2) : h) };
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

/** Whether `ip` is a private IPv4 address: RFC 1918, or carrier-grade NAT (100.64.0.0/10, a tailnet's). */
const privateIPv4 = (ip: string) => {
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};

/** The setting app_front (`<private IPv4>:<port>`, as legacy's edge.front) as a Front, or the reason it is not one. */
export function parseFront(v: string): Front | { problem: string } {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(v);
  // A private address only (a tailnet's or a private network's): the front door reaches it there, and nothing listens on a public
  // interface.
  if (!m || !isIPv4(m[1] ?? "") || !privateIPv4(m[1] ?? "")) return { problem: `app_front ${JSON.stringify(v)} must be a private IPv4 address (a tailnet's 100.64.0.0/10, or 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16) and a port, such as 100.64.0.1:8445` };
  const port = Number(m[2]);
  if (port < 1024 || port > 65535 || port === 3121 || port === 3130 || port === DOOR_PORT) return { problem: `app_front's port must be 1024-65535 and not 3121, 3130 or ${DOOR_PORT} (the board's, the gate's and the module door's own), not ${port}` };
  return { address: m[1] ?? "", port };
}

// The ports a kept legacy address can't take: the board's and the gate's loopback sites, the module door and monitoring's Grafana
// site. The old apps-node URLs' redirect sites are allocated around the kept addresses (compose.ts appsNodeSites), so the range
// they use is not reserved here: a legacy board on one of them keeps its origin.
const TAKEN = new Set([3121, 3130, DOOR_PORT, 8444]);
/** The reason a port can't be one of a migrated install's kept addresses, or null. */
export const portProblem = (p: number) =>
  Number.isInteger(p) && (p === 443 || (p >= 1024 && p <= 65535)) && !TAKEN.has(p)
    ? null
    : `port ${p} can't be one of the board's addresses (443 or 1024-65535, not 3121, 3130, ${DOOR_PORT} or 8444)`;

const APP_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** The reason an old apps-node URL can't be kept, or null: the port is the apps node's own (any), the name an app's. */
export const appPortProblem = (a: AppPort): string | null => (Number.isInteger(a.port) && a.port >= 1 && a.port <= 65535 && APP_NAME.test(a.app) ? null : `${a.app}:${a.port} is not an old app URL`);

/** The reason a kept board port or redirect list is not usable, or null. */
function keptProblem(e: Exposure): string | null {
  if (e.mode !== "tailscale" && e.mode !== "public") return null;
  const board = e.mode === "tailscale" ? (e.port ?? 443) : 443;
  const redirect = e.redirect ?? [];
  for (const p of [board, ...redirect]) {
    const why = portProblem(p);
    if (why) return why;
  }
  if (e.mode === "tailscale") {
    const apps = e.apps ?? [];
    if (apps.length > APPS_NODE_MAX) return `more than ${APPS_NODE_MAX} old app URLs`;
    for (const a of apps) {
      const why = appPortProblem(a);
      if (why) return why;
    }
    if (new Set(apps.map((a) => a.port)).size !== apps.length) return "an old app URL's port is listed twice";
    // Its redirect site is published on the tailnet address beside the board's ports: it may take none of them.
    const sites = apps.map((a, i) => appSitePort(a, i));
    if (new Set(sites).size !== sites.length) return "two old app URLs' redirect sites share a port";
    for (const s of sites) {
      const why = portProblem(s);
      if (why) return why;
      if (s === board || redirect.includes(s)) return `port ${s} is both an old app URL's redirect site and the board's`;
    }
  }
  if (redirect.includes(board)) return `port ${board} is the board's own and can't also redirect to it`;
  if (new Set(redirect).size !== redirect.length) return "a redirect port is listed twice";
  return null;
}

// Nothing a name or an address carries reaches a config file unchecked.
export function checked(e: Exposure): Exposure {
  const kept = keptProblem(e);
  if (kept) throw new Error(kept);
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
  if (e.mode === "cloudflare") for (const h of [...(e.hosts ?? []), ...(e.apps ?? [])]) if (!APP_HOST.test(h) || h !== h.toLowerCase()) throw bad("app hostname", h);
  return e;
}

// What a browser navigation gets while Caddy cannot reach the kernel (restarting, or just down): the page checks /ready every 3 s and reloads
// when the Board answers, and after 90 s stops and offers a Reload button. It claims no update: the kernel might only be down. It mirrors the
// held kernel's page (core/src/http/index.ts). Colours meet WCAG AA in light and dark.
const DOWN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reconnecting to AidenHQ</title>
<style>:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#4d4d4d;--btn:#1f4fd8}@media(prefers-color-scheme:dark){:root{--bg:#121212;--fg:#f2f2f2;--muted:#b8b8b8;--btn:#8fb0ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:24px;box-sizing:border-box}
main{max-width:28rem}h1{font-size:1.25rem;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}
button{font:inherit;padding:8px 16px;border-radius:6px;border:2px solid var(--btn);background:var(--btn);color:var(--bg);cursor:pointer}[hidden]{display:none}</style></head>
<body><main role="status"><h1>Reconnecting to AidenHQ</h1><p id="wait">This page reloads by itself when the Board is back.</p>
<p id="gone" hidden>This is taking longer than usual.</p><button id="reload" hidden onclick="location.reload()">Reload</button></main>
<script>var t=Date.now(),h=setInterval(function(){if(Date.now()-t>90000){clearInterval(h);wait.hidden=true;gone.hidden=false;reload.hidden=false;return}
fetch("/ready",{cache:"no-store"}).then(function(r){if(r.ok)location.reload()},function(){})},3000)</script></body></html>`;
const DOWN_JSON = JSON.stringify({ code: "unavailable", why: "AidenHQ is reconnecting" });
// Caddy reads `{name}` as a placeholder in a response body: a backslash keeps each brace literal.
const literal = (s: string) => s.replaceAll("{", "\\{");

const GLOBAL = `{
	admin off
	persist_config off
	auto_https disable_redirects
	# Caddy's default waits forever for open connections (the board's event streams) when it stops: Docker killed it after 10 s.
	grace_period 2s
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
# Compression is the proxy's job in every mode (the kernel sends plain bytes). The allow list names text types only, so an event
# stream (text/event-stream) can never match and keeps flushing frame by frame.
(compress) {
	encode zstd gzip {
		minimum_length 512
		match {
			header Content-Type text/html*
			header Content-Type text/css*
			header Content-Type text/javascript*
			header Content-Type application/javascript*
			header Content-Type application/json*
			header Content-Type application/manifest+json*
			header Content-Type image/svg+xml*
			header Content-Type text/plain*
		}
	}
}
(upstream) {
	import compress
	reverse_proxy ${KERNEL} {
		import strip
		header_up X-Forwarded-Proto {scheme}
	}
}
# From outside (a public name, the tailnet, the tunnel) the probe header is dropped; the loopback sites keep it, for the updater.
(outside) {
	import compress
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
# A module's own web service that signs people in itself (Grafana): no probe header exists to drop, and the gate's secret is stripped.
# The Board's sign-in cookies are host-scoped, not port-scoped, so a service on the same host at another port gets none of them.
(trusted) {
	import strip
	header_up Cookie "(^|;\\s*)(__Host-)?better-auth\\.[^;=]+=[^;]*" "$1"
	header_up Cookie ";\\s*;" ";"
	header_up Cookie "^;\\s*" ""
	header_up Cookie ";\\s*$" ""
	header_up X-Forwarded-Proto {scheme}
}
# Caddy's own answer when the kernel does not respond (502, 503 or 504): a page for a browser navigation, JSON for a caller that asks for it.
(down_reply) {
		header Retry-After 3
		header Cache-Control no-store
		@json header Accept *application/json*
		handle @json {
			header Content-Type application/json
			respond <<JSON
${literal(DOWN_JSON)}
JSON {err.status_code}
		}
		@page {
			method GET HEAD
			header Accept *text/html*
		}
		handle @page {
			header Content-Type "text/html; charset=utf-8"
			respond <<HTML
${literal(DOWN_PAGE)}
HTML {err.status_code}
		}
		handle {
			respond "aidenhq-down" {err.status_code}
		}
}
(down) {
	handle_errors 502 503 504 {
		import down_reply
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
	import down
}
http://:3130 {
	import gate_loop
}
`;

// The apps' doors reached from a LAN or a tailnet (compose publishes it on the host's address there as 3130): the outside hygiene.
const APPS_OUTSIDE = `http://:3132 {
	import gate_outside
}
`;

const HEAD = "# written by aidenhq-updater; edits are replaced\n";
const off = (global: string) => global.replace("auto_https disable_redirects", "auto_https off");

/** An old apps-node URL (legacy's own tailnet node for apps): the node serves its port to this site on the host's tailnet address, and
 * it sends the browser to the app's door, where the owner signs in. */
const appsNodeRedirect = (a: AppPort, i: number, appOrigin: string) => `# The old apps-node URL of ${a.app} (port ${a.port}): the app's door.
http://:${appSitePort(a, i)} {
	redir ${appOrigin.replace("{app}", a.app)}{uri} 302
}
`;

/** A legacy address the install kept (a port the board or its admin listener once answered on): it sends the browser to the board,
 * and a Paperclip task link (`/<prefix>/issues/<identifier>`, old chat messages carry them) to that task on the board. */
function redirectSite(host: string, origin: string, tls = ""): string {
  return `# A legacy address of this install: it sends the browser to the board.
https://${host} {
${tls}	@task path_regexp task ^/[A-Za-z0-9_-]+/issues/([A-Za-z0-9]+-[0-9]+)/?$
	handle @task {
		redir ${origin}/#/t/{re.task.1} 302
	}
	handle {
		redir ${origin}{uri} 308
	}
	import response
}
`;
}

/** The Caddyfile for one mode. Every site forwards to the one kernel listener with the Host header kept. */
export function renderCaddy(e: Exposure, door = false, web: TrustedWeb[] = []): string {
  checked(e);
  // Each trusted service: an https site on the board's host in public and tailscale, the tunnel's own name in cloudflare, none in local.
  const site = (t: TrustedWeb, host: string, tls = "") => `# ${t.module}'s own web service, which signs people in itself (never an app behind the gate).
${host} {
${tls}	reverse_proxy ${t.upstream} {
		import trusted
	}
	import response
}
`;
  switch (e.mode) {
    case "local":
      return `${HEAD}${off(GLOBAL)}${LOOPBACK}${e.lan ? APPS_OUTSIDE : ""}`;
    case "public": {
      const acme = `		issuer acme {
			profile shortlived
			disable_http_challenge
		}
`;
      const tls = (args = "") => `	tls${args} {
${acme}	}
`;
      const global = GLOBAL.replace("	servers {", `	default_sni ${e.ip}\n	on_demand_tls {\n		ask http://${GATE}/.aidenhq/door-ask\n	}\n	servers {`);
      // An app's door is one label under the sslip name; its certificate is ordered at the first handshake, only if the kernel says an app lives there.
      return `${HEAD}${global}${LOOPBACK}https://${e.ip} {
${tls()}	import outside
	import down
	import response
}
https://${signinHost(e.ip)} {
${tls(" force_automate")}	import outside
	import down
	import response
	header Cache-Control no-store
}
${door ? `# The module door: a module's own web app for AidenHQ admins, on the board's own address (the gate sets nothing a board cookie answers to).
https://${e.ip}:${DOOR_PORT} {
${tls()}	import gate_outside
	import response
}
` : ""}${redirectPorts(e).map((p) => redirectSite(`${e.ip}:${p}`, originOf(e), tls())).join("")}${web.map((t) => site(t, `https://${e.ip}:${t.port}`, tls())).join("")}https://*.${dashes(e.ip)}.sslip.io {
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
      return `${HEAD}${GLOBAL}${LOOPBACK}${APPS_OUTSIDE}${originOf(e)} {
	import outside
	import down
	import response
}
${door ? `# The module door: a module's own web app for AidenHQ admins, on the board's own name.
https://${e.name}:${DOOR_PORT} {
	import gate_outside
	import response
}
` : ""}${redirectPorts(e).map((p) => redirectSite(p === 443 ? e.name : `${e.name}:${p}`, originOf(e))).join("")}${web.map((t) => site(t, `https://${e.name}:${t.port}`)).join("")}${(e.apps ?? []).map((a, i) => appsNodeRedirect(a, i, appOriginOf(e))).join("")}`;
    case "cloudflare":
      // The tunnel reaches Caddy over the compose network: no inbound port, and the Host the visitor used is what the upstream sees.
      // The board and sign-in names go to the kernel; apps, doors and every other name under the domain go to the gate.
      return `${HEAD}${off(GLOBAL)}${LOOPBACK}http://:${CLOUDFLARE_PORT} {
	@kernel host board.${e.domain} signin.${e.domain}
	handle @kernel {
		import outside
	}
${(e.apps === undefined ? [] : web.filter((t) => !appOwns(t, e.domain, e.apps))).map((t) => `	@${t.module} host ${t.label}.${e.domain}
	handle @${t.module} {
		reverse_proxy ${t.upstream} {
			import trusted
		}
	}
`).join("")}	handle {
		import gate_outside
	}
	# Only the board's own names get the reconnect page: the apps' and services' failures stay theirs.
	handle_errors 502 503 504 {
		@boardhost host board.${e.domain} signin.${e.domain}
		handle @boardhost {
			import down_reply
		}
	}
	import response
}
`;
  }
}

/** The front door's own Caddy (compose service `front`, only while app_front is set): on the host's network, bound to that private
 * address alone as legacy's gate was, to the gate through the loopback apps site, with the outside hygiene. Its own container,
 * so an address it can't bind (the tailnet not up yet) never stops the board: Caddy exits and Docker starts it again. */
export function renderFrontCaddy(f: Front): string {
  const p = parseFront(`${f.address}:${f.port}`);
  if ("problem" in p) throw new Error(p.problem);
  return `${HEAD}${off(GLOBAL)}http://:${p.port} {
	bind ${p.address}
	reverse_proxy 127.0.0.1:3130 {
		import strip
		header_up -X-Aidenhq-Probe
		header_up X-Forwarded-Proto {scheme}
	}
}
`;
}

/** The hostnames that need a rule of their own: not the domain's fixed names, nor any name the one-label wildcard already covers. */
export function tunnelHosts(domain: string, hosts: string[]): string[] {
  const fixed = new Set([...["board", "signin", "apps", "door", ...TRUSTED_WEB.map((t) => t.label)].map((n) => `${n}.${domain}`), `*.${domain}`]);
  const covered = (h: string) => h.endsWith(`.${domain}`) && !h.slice(0, -domain.length - 1).includes(".");
  return [...new Set(hosts)].filter((h) => !fixed.has(h) && !covered(h)).sort();
}

/** cloudflared's config for a domain: every public name goes to Caddy. The tunnel id comes from the credentials the owner linked. */
export function renderCloudflared(domain: string, tunnelId: string, hosts: string[] = []): string {
  if (!HOST.test(domain)) throw bad("domain", domain);
  for (const h of hosts) if (!APP_HOST.test(h) || h !== h.toLowerCase()) throw bad("app hostname", h);
  if (!/^[0-9a-f-]{36}$/.test(tunnelId)) throw bad("tunnel id", tunnelId);
  const rule = (hostname: string) => `  - hostname: ${hostname}\n    service: http://caddy:${CLOUDFLARE_PORT}\n`;
  return [
    `tunnel: ${tunnelId}`,
    "credentials-file: /etc/cloudflared/credentials.json",
    "ingress:",
    ...["board", "signin", "apps", "door"].map((n) => rule(`${n}.${domain}`).trimEnd()),
    // Every app and My apps hostname, whatever its zone (as legacy's compile routed each exact name): the gate's own 404 answers an unknown one.
    ...tunnelHosts(domain, hosts).map((h) => rule(h.startsWith("*.") ? `"${h}"` : h).trimEnd()),
    rule(`"*.${domain}"`).trimEnd(),
    "  - service: http_status:404",
    "",
  ].join("\n");
}

// Exposure (plan p7 Task 4): how the install is reached, the Caddy config for each mode, and applying a change. Every host change
// goes through the updater: the kernel only asks for a mode through the socket's `config` verb. The modes here are `local`,
// `public`, `tailscale` and `cloudflare` (`gateway` runs on the hosted platform, which has no updater); the tailnet is optional,
// and no mode depends on a hosted service.
import { chmodSync, chownSync, existsSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { Paths, type Exposure } from "./compose.ts";
import { checked, publicIPv4Problem, renderCaddy, renderCloudflared, signinHost, KERNEL, GATE, CLOUDFLARE_PORT } from "./caddy.ts";
import { writeWhole, type Exec } from "./host.ts";

export type { Exposure } from "./compose.ts";
export { publicIPv4Problem, renderCaddy, renderCloudflared, signinHost };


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
  z.object({ mode: z.literal("cloudflare"), domain: z.string(), hosts: z.array(z.string()).optional() }),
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

/** The tunnel the vault's credentials name, checked with the config they render, before anything is written. */
function tunnelOf(ops: ExposureOps, e: Extract<Exposure, { mode: "cloudflare" }>): { creds: string; id: string } {
  const creds = ops.vault("cloudflared_credentials.json");
  if (!creds) throw new Error("cloudflare: the vault has no cloudflared_credentials.json (link the tunnel first)");
  const id = z.object({ TunnelID: z.string() }).safeParse(JSON.parse(creds));
  if (!id.success) throw new Error("cloudflare: cloudflared_credentials.json carries no TunnelID");
  renderCloudflared(e.domain, id.data.TunnelID, e.hosts);
  return { creds, id: id.data.TunnelID };
}

/**
 * Only the tunnel's routes changed (an app was shared at another hostname): cloudflared's config is written again and cloudflared
 * alone is recreated. Caddy, the firewall and every other container stay up.
 */
export async function applyRoutes(ops: ExposureOps, e: Exposure): Promise<void> {
  if (e.mode !== "cloudflare") return;
  const paths = ops.paths ?? Paths;
  const t = tunnelOf(ops, e);
  const dir = join(paths.opt, "cloudflared");
  writeWhole(join(dir, "config.yml"), renderCloudflared(e.domain, t.id, e.hosts), 0o640);
  asCloudflared(join(dir, "config.yml"));
  const r = await ops.run([...ops.compose, "up", "-d", "--force-recreate", "cloudflared"]);
  if (r.code !== 0) throw new Error(`restarting cloudflared failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
}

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
  const tunnel = e.mode === "cloudflare" ? tunnelOf(ops, e) : undefined;
  writeWhole(join(paths.opt, "Caddyfile"), renderCaddy(e));
  if (e.mode === "cloudflare" && tunnel) {
    // The credential is readable by the updater and the cloudflared runtime's group only.
    writeWhole(join(dir, "credentials.json"), tunnel.creds, 0o640);
    writeWhole(join(dir, "config.yml"), renderCloudflared(e.domain, tunnel.id, e.hosts), 0o640);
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

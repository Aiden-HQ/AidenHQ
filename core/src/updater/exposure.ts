// Exposure (plan p7 Task 4): how the install is reached, the Caddy config for each mode, and applying a change. Every host change
// goes through the updater: the kernel only asks for a mode through the socket's `config` verb. The modes here are `local`,
// `public` and `tailscale` (`gateway` runs on the hosted platform, which has no updater); the tailnet is optional, and no mode
// depends on a hosted service.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { DOOR_PORT, Paths, type Exposure, type Front } from "./compose.ts";
import { TRUSTED_WEB, trustedOf, type TrustedWeb } from "./trusted-web.ts";
import { checked, publicIPv4Problem, renderCaddy } from "./caddy.ts";
import { writeWhole, type Exec } from "./host.ts";
import { errText, until } from "../kinds/index.ts";

export type { Exposure } from "./compose.ts";

export type HostFacts = { tailnet: { name: string; ip: string } | null; publicIPv4: string | null };

/** The operator's SSH session (`SSH_CONNECTION`) from the nearest ancestor process that has one: `sudo` drops it from the updater's
 *  own environment, and root reads any process's /proc. `read` returns a /proc file's text, or null. */
export function ancestorSshSession(pid: number, read: (path: string) => string | null): string | undefined {
  for (let i = 0; i < 16 && pid > 1; i++) {
    const env = read(`/proc/${pid}/environ`)?.split("\0").find((v) => v.startsWith("SSH_CONNECTION="));
    if (env) return env.slice("SSH_CONNECTION=".length);
    // stat: "pid (comm) state ppid …"; comm may hold spaces and parentheses, so the fields after its last ')' are read.
    const stat = read(`/proc/${pid}/stat`);
    const ppid = Number(stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!Number.isInteger(ppid)) return undefined;
    pid = ppid;
  }
  return undefined;
}

/** The tunnel a laptop opens to reach a local-only board, as a command that works when pasted (legacy setup's `ssh_tunnel`): the
 *  public address the operator's own SSH session reached (`SSH_CONNECTION`), else the host's public IPv4, else the private address
 *  the session reached (an operator on the same LAN or VPN), else the hostname. A session's port goes only with its own address. */
export function sshTunnel(o: { user: string; sshConnection?: string | undefined; publicIPv4: string | null; hostname: string }): string {
  const [, , server = "", port = ""] = (o.sshConnection ?? "").trim().split(/\s+/);
  // Inherited text, printed in a command to paste: only an IP address and a port number are ever used.
  const usable = isIP(server) !== 0 && !/^(127\.|0\.|::1$|fe80:)/i.test(server);
  const isPublic = usable && (server.includes(":") ? !/^f[cd]/i.test(server) : publicIPv4Problem(server) === null);
  const session = usable && (isPublic || !o.publicIPv4);
  const dest = session ? server : o.publicIPv4 || o.hostname;
  const p = session && /^\d{1,5}$/.test(port) && Number(port) <= 65535 && port !== "22" ? ` -p ${port}` : "";
  return `ssh -N${p} -L 3121:localhost:3121 ${o.user}@${dest}`;
}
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
  z.object({ mode: z.literal("tailscale"), name: z.string(), ip: z.string(), port: z.number().int().optional() }),
]);

// The board port an install cut over from legacy kept (`kept.json`, written by the retired cutover): its other kept addresses are retired.
const KeptPort = z.object({ mode: z.string(), host: z.string(), port: z.number().int().optional() });

/** `e` with the board port this host kept, when `e` is the tailnet name it was kept on. */
export function withKeptPort(e: Exposure, dir: string): Exposure {
  const file = join(dir, "kept.json");
  if (e.mode !== "tailscale" || !existsSync(file)) return e;
  const k = KeptPort.parse(JSON.parse(readFileSync(file, "utf8")));
  return k.mode === "tailscale" && k.host === e.name && k.port && k.port !== 443 ? { ...e, port: k.port } : e;
}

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
      writeWhole(file, `${JSON.stringify(checked(e), null, 2)}\n`, { mode: 0o600 });
    },
    begin(previous: Exposure, next: Exposure) {
      writeWhole(marker, `${JSON.stringify({ previous: checked(previous), next: checked(next) }, null, 2)}\n`, { mode: 0o600 });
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
  /** A module door exists (the kernel said so): 8447 is routed, published and opened only then. */
  door(): boolean;
  /** The enabled foreign modules (the kernel's last push): a module's own web service (monitoring's Grafana) is routed, published and opened only while it is on. */
  enabled?(): string[];
  /** The web services the last render published (a release without the module's service publishes none); default: those of `enabled`. */
  published?(): TrustedWeb[];
};

/** Runs `argv`, throwing with `what` and the command's own words when it fails. */
async function must(ops: ExposureOps, argv: string[], what: string) {
  const r = await ops.run(argv);
  if (r.code !== 0) throw failed(what, r);
  return r;
}
const failed = (what: string, r: { code: number; out: string; err: string }) => new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);

/** The Caddy config, the firewall's 443 and the containers for `e`. Throws on the first failure. */
export async function applyExposure(ops: ExposureOps, e: Exposure): Promise<void> {
  checked(e);
  const paths = ops.paths ?? Paths;
  writeWhole(join(paths.opt, "Caddyfile"), renderCaddy(e, ops.door(), trustedOf(ops.enabled?.())));
  await syncFirewall(ops, e);
  const before = JSON.stringify(ops.published?.());
  await ops.rerender(e);
  // What the render publishes is known only now: a port the new mode publishes (or no longer does) is opened (or closed) in ufw too.
  if (JSON.stringify(ops.published?.()) !== before) await syncFirewall(ops, e);
  // The kernel's board origin is part of its environment: compose recreates it only when the new mode changed that. Caddy reads its
  // file once (admin is off), so it is always recreated: that is its reload.
  await must(ops, [...ops.compose, "up", "-d", "--remove-orphans"], "applying the new compose file");
  await must(ops, [...ops.compose, "up", "-d", "--force-recreate", "caddy"], "starting Caddy");
}

// 443, the module door's 8447 (only while a door exists) and a trusted web service's port (only while its module is on) are opened
// in an active ufw only for public mode, and only by the updater: a marker per port records a rule it added, so leaving public mode
// removes exactly those rules and never an operator's own.
// A host without ufw needs nothing.
export async function syncFirewall(ops: ExposureOps, e: Exposure): Promise<void> {
  const paths = ops.paths ?? Paths;
  const status = await ops.run(["ufw", "status"]);
  const active = status.code === 0 && /^Status: active/m.test(status.out);
  const web = (ops.published?.() ?? trustedOf(ops.enabled?.())).map((t) => t.port);
  const marked = existsSync(paths.opt) ? readdirSync(paths.opt).flatMap((f) => /^ufw-(\d+)-added$/.exec(f)?.[1] ?? []).map(Number) : [];
  const wanted = (port: number) => port === 443 || (port === DOOR_PORT ? ops.door() : web.includes(port));
  const ports = [...new Set([443, DOOR_PORT, ...TRUSTED_WEB.map((t) => t.port), ...marked])];
  for (const port of ports) await firewallPort(ops, paths, e, port, status, active, wanted(port));
  await legacyPublicTable(ops, e.mode === "public" ? ports.filter(wanted).sort((a, b) => a - b) : []);
}

const MARK = "aidenhq-updater";
/**
 * A host moved from legacy keeps legacy's public firewall (ops/vm/public-fw.sh): its forward chain drops everything new arriving on
 * the public interface, and a Docker-published port arrives through DNAT and that chain. An accept in any other chain cannot undo
 * its drop, so the ports the core publishes get one marked rule there, matched on the port the client reached. The unit renders
 * the table afresh at boot, before the updater starts, and the updater's start syncs again.
 */
async function legacyPublicTable(ops: ExposureOps, ports: number[]): Promise<void> {
  const list = await ops.run(["nft", "-a", "list", "chain", "inet", "aidenhq_public", "forward"]);
  // No nft or no such table: not a host legacy's firewall is on.
  if (list.code !== 0 || !/\bchain forward\b/.test(list.out)) return;
  const want = ports.length ? `${MARK} ${ports.join(",")}` : null;
  const ours = [...list.out.matchAll(new RegExp(`comment "(${MARK}[^"]*)" # handle (\\d+)`, "g"))];
  if (ours.length === (want ? 1 : 0) && (!want || ours[0]?.[1] === want)) return;
  const batch = [
    ...ours.map((m) => `delete rule inet aidenhq_public forward handle ${m[2]}`),
    ...(want ? [`insert rule inet aidenhq_public forward meta l4proto tcp ct status dnat ct original proto-dst { ${ports.join(", ")} } accept comment "${want}"`] : []),
  ];
  // One nft invocation is one transaction: the old rule never goes without the new one.
  await must(ops, ["nft", batch.join("; ")], "letting the published ports through the public firewall");
}

async function firewallPort(ops: ExposureOps, paths: Paths, e: Exposure, port: number, status: { code: number; out: string }, active: boolean, wanted: boolean): Promise<void> {
  // 443's marker keeps the name it always had.
  const marker = join(paths.opt, `ufw-${port}-added`);
  if (e.mode === "public" && wanted) {
    if (!active) return;
    if (new RegExp(`^${port}(/tcp)?\\s+ALLOW`, "m").test(status.out)) return;
    await must(ops, ["ufw", "allow", `${port}/tcp`], `allowing ${port} in ufw`);
    writeWhole(marker, `${port}/tcp\n`, { mode: 0o600 });
    return;
  }
  if (existsSync(marker)) {
    // ufw keeps its rules while it is disabled, so the rule is deleted either way. The marker stays until the rule is gone (or was
    // never there), so a failed delete is tried again at the next switch.
    // `ufw status` failed: nothing is known of the rule, so the marker stays for the next switch.
    if (status.code !== 0) return;
    const r = await ops.run(["ufw", "delete", "allow", `${port}/tcp`]);
    if (r.code !== 0) {
      // `ufw show added` lists the configured rules whether or not ufw is active.
      const left = await ops.run(["ufw", "show", "added"]);
      if (left.code !== 0 || new RegExp(`^ufw allow ${port}(/tcp)?\\s*$`, "m").test(left.out)) {
        if (!active) return;
        throw failed(`removing the ${port} rule from ufw`, r);
      }
    }
    rmSync(marker, { force: true });
  }
}

export type Switch = { ok: true; url: string; notes: string[] } | { ok: false; hop: string; restored: boolean };

/** Applies `next` and verifies its route. A failure puts `previous` back and verifies that too (the caller alerts with the hop);
 * the stored exposure is `next` only after its route verified. */
export async function switchExposure(
  ops: ExposureOps,
  verify: Verify,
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
    hop = errText(e);
  }
  const back = await restore(ops, verify, store, previous);
  // The previous mode would not come back either: the caller's alert says so and the installer rerun repairs access.
  if (back.threw) hop = `${hop}; putting ${previous.mode} back failed too (${back.threw})`;
  return { ok: false, hop, restored: back.restored };
}

type Verify = (e: Exposure) => Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>;

/** Applies and verifies `previous` again. Once it verified it is the stored exposure and the switch marker goes; otherwise the
 * marker stays, so the next start tries again. */
async function restore(ops: ExposureOps, verify: Verify, store: ReturnType<typeof exposureStore>, previous: Exposure): Promise<{ restored: boolean; threw?: string }> {
  let restored = false;
  let threw: string | undefined;
  try {
    await applyExposure(ops, previous);
    restored = (await verify(previous)).ok;
  } catch (e) {
    threw = errText(e);
  }
  if (restored) {
    // The stored exposure is the one now live, whether or not the cut came after it was written.
    store.write(previous);
    store.end();
  }
  return threw === undefined ? { restored } : { restored, threw };
}

/** At the updater's start: a switch it died in the middle of is undone (the previous mode applied and verified), because the new
 * mode never verified. Returns what happened, for an alert; null when nothing was interrupted. */
export async function recoverExposure(
  ops: ExposureOps,
  verify: Verify,
  store: ReturnType<typeof exposureStore>,
): Promise<{ undone: Exposure["mode"]; restored: boolean } | null> {
  const cut = store.interrupted();
  if (!cut) return null;
  const { restored } = await restore(ops, verify, store, cut.previous);
  return { undone: cut.next.mode, restored };
}

/** A front door is up only once the gate answers through it, on the address the front door uses: the gate's own answer, never
 *  whatever else might hold that address and port. */
export async function frontAnswers(front: Front, get: typeof fetch = fetch): Promise<void> {
  const url = `http://${front.address}:${front.port}/.aidenhq/live`;
  await until(`the gate to answer at ${url}`, 30_000, () => get(url, { redirect: "manual", signal: AbortSignal.timeout(3000) }).then(async (x) => x.status === 200 && (await x.text()).includes("aidenhq-gate"), () => false), { every: 1000 });
}

/** Joins the host to a tailnet with the auth key in `keyFile` (root-only, never argv). */
export async function tailscaleUp(run: Exec, keyFile: string): Promise<void> {
  const r = await run(["tailscale", "up", `--auth-key=file:${keyFile}`], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`joining the tailnet failed: ${(r.err || r.out).trim().slice(0, 300)}`);
}

/** A later switch to the tailnet on a host not on one: the vault's `tailscale_authkey`, if it holds one, joins it, so the switch needs
 *  no shell on the host. `install` first puts Tailscale on a host installed without it. The key passes through a root-only file in
 *  `dir`, removed after. False when the vault holds none. */
export async function joinWithVaultKey(d: { run: Exec; vault(name: string): Promise<string | undefined>; dir: string; install(): Promise<void> }): Promise<boolean> {
  const key = await d.vault("tailscale_authkey");
  if (!key) return false;
  if ((await d.run(["sh", "-c", "command -v tailscale"], { timeoutMs: 15_000 })).code !== 0) await d.install();
  mkdirSync(d.dir, { recursive: true, mode: 0o700 });
  const file = join(d.dir, `tailscale-key-${randomUUID()}`);
  writeFileSync(file, key, { mode: 0o600 });
  try {
    await tailscaleUp(d.run, file);
  } finally {
    rmSync(file, { force: true });
  }
  return true;
}

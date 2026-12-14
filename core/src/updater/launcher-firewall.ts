// The launcher's two listeners sit on the computers network's gateway address (compose.ts): boxes call the box listener from the
// computers bridge, and the kernel calls the control listener from its compose network. Both arrive on the host's INPUT, where an
// active ufw with "deny incoming" (common on tailnet-only hosts) drops them: computer-net.sh's own nft accept cannot override
// another table's drop. So wherever ufw is installed (active or not, so enabling it later breaks nothing) the updater keeps one
// allow rule per listener, scoped to the bridge it is reached from, marked by its comment: a stale one (a recreated network's old
// bridge) is deleted, an operator's own rule never is. firewalld needs nothing: Docker puts its bridges in its accepting zone.
import { BOX_NET, PROJECT } from "./compose.ts";

/** Runs a command (host.ts `Exec`): its exit code (127 when the program is missing) and output. */
type Exec = (argv: string[]) => Promise<{ code: number; out: string; err: string }>;

const MARK = "aidenhq-launcher";
/** The compose network the kernel joins (compose.ts `internal`). */
const KERNEL_NETWORK = `${PROJECT}_internal`;

type LauncherRule = { iface: string; port: number };
/** One rule as `ufw show added` prints it, without its leading `ufw` and its comment: also the argv that adds or deletes it. */
const spec = (r: LauncherRule) => ["allow", "in", "on", r.iface, "to", BOX_NET.gateway, "port", String(r.port), "proto", "tcp"];
// Any allow of this shape, whoever added it; ours carry the marker. An operator's identical rule is theirs: never re-added (ufw would
// move our marker onto it) and never deleted.
const SHOWN = /^ufw (allow in on \S+ to \S+ port \d+ proto tcp)(?: comment '([^']*)')?$/gm;

/** The bridge a Docker network's containers arrive on: its own name option, else Docker's `br-<id>`; null when there is no such
 *  network. An inspect that fails otherwise (Docker restarting) throws, so a sync never drops a rule it can't judge. */
async function bridgeOf(run: Exec, network: string): Promise<string | null> {
  const r = await run(["docker", "network", "inspect", network, "-f", '{{.Id}}|{{index .Options "com.docker.network.bridge.name"}}']);
  if (r.code !== 0 && /no such network|not found/i.test(r.err)) return null;
  if (r.code !== 0) throw new Error(`reading the ${network} network failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
  // A missing option prints as `<no value>` or nothing, depending on Docker's version.
  const [id = "", name = ""] = r.out.trim().split("|");
  if (!/^[0-9a-f]{12,}$/.test(id)) return null;
  return name && name !== "<no value>" ? name : `br-${id.slice(0, 12)}`;
}

/** The rules the launcher needs now: the box listener from the computers bridge, the control listener from the kernel's network (once it exists). */
export async function launcherRules(run: Exec): Promise<LauncherRule[]> {
  const kernel = await bridgeOf(run, KERNEL_NETWORK);
  return [{ iface: BOX_NET.bridge, port: BOX_NET.boxPort }, ...(kernel ? [{ iface: kernel, port: BOX_NET.controlPort }] : [])];
}

/** Makes ufw's marked rules exactly `want`: idempotent, and a host without ufw needs nothing. Throws when ufw refuses a change. */
export async function syncLauncherRules(run: Exec, want: LauncherRule[]): Promise<void> {
  const shown = await run(["ufw", "show", "added"]);
  if (shown.code === 127) return;
  if (shown.code !== 0) throw new Error(`reading ufw's rules failed (exit ${shown.code}): ${(shown.err || shown.out).trim().slice(0, 300)}`);
  const rules = [...shown.out.matchAll(SHOWN)];
  const present = new Set(rules.map((m) => m[1] ?? ""));
  const ours = new Set(rules.filter((m) => m[2] === MARK).map((m) => m[1] ?? ""));
  const wanted = new Map(want.map((r) => [spec(r).join(" "), spec(r)]));
  for (const rule of ours) {
    if (wanted.has(rule)) continue;
    const r = await run(["ufw", "delete", ...rule.split(" "), "comment", MARK]);
    if (r.code !== 0) throw new Error(`removing the stale launcher rule from ufw failed: ${(r.err || r.out).trim().slice(0, 300)}`);
  }
  for (const [line, argv] of wanted) {
    if (present.has(line)) continue;
    const r = await run(["ufw", ...argv, "comment", MARK]);
    if (r.code !== 0) throw new Error(`allowing the launcher's port ${argv[7]} in ufw failed: ${(r.err || r.out).trim().slice(0, 300)}`);
  }
}

// The host half of `aidenhq-updater install` (plan p7 Task 6): packages from their vendors' apt repositories at the exact versions in
// host-pins.json (each signing key trusted only when the downloaded file holds exactly the pinned fingerprint), Docker's daemon
// caps, runsc and the systemd units. Every step is idempotent and throws on failure; a rerun converges.
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildCacheCeilingGb, dataRootOf, diskBytesAt, mergeCaps } from "./daemon.ts";
import { Paths, UID } from "./compose.ts";
import { failure, reason, type Exec, type Result } from "./host.ts";
import pins from "./host-pins.json" with { type: "json" };
import kernelUpdatesScript from "./kernel-updates.sh" with { type: "text" };
import { APPS_NODE_UNIT } from "./apps-node.ts";

const PIN_KEYS = ["docker", "tailscale", "gvisor"] as const;
/** Where the setup writes: `etc` for /etc (tests point it at a temp dir). */
type Roots = { etc: string };
const ROOTS: Roots = { etc: "/etc" };

const UPDATER_UNIT = (bin: string) => `# The host program that installs, verifies and updates AidenHQ.
[Unit]
Description=AidenHQ updater
After=docker.service
# The package step restarts Docker; the updater must survive it.
Wants=docker.service

[Service]
Type=simple
ExecStart=${bin} serve
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;

// Kernel packages from the distro's -updates pocket, daily, and the kernels they supersede pruned (kernel-updates.sh, a copy of
// legacy's ops/vm one, says why a timer and not unattended-upgrades). The reboot itself is the updater's (reboot.ts: when idle, in the quiet window).
const KERNEL_UPDATES_SERVICE = (script: string) => `[Unit]
Description=AidenHQ kernel updates: installed linux* packages from the distro's -updates pocket, then prune superseded kernels
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/bash ${script}
# apt lists, a kernel image's unpack and the initramfs rebuild take minutes; systemd's 90 s default would kill it mid-run.
TimeoutStartSec=45min
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Nice=10
IOSchedulingClass=idle
`;
const KERNEL_UPDATES_TIMER = `[Unit]
Description=AidenHQ kernel updates once a day (installed linux* packages from -updates, superseded kernels pruned)

[Timer]
OnCalendar=*-*-* 04:30
RandomizedDelaySec=20min
Persistent=true

[Install]
WantedBy=timers.target
`;
/** The linux* lifts for the host's own base, -updates and -security pockets (990: over another repo's 500, below a downgrade's 1000),
 * written as legacy's setup writes them. Ubuntu's pockets differ by Suite (a=), Debian's by Codename (n=). */
const kernelPins = (distro: string, codename: string) =>
  ["", "-updates", "-security"].map((p) => `Package: linux*\nPin: release o=${distro},${distro === "ubuntu" ? "a" : "n"}=${codename}${p}\nPin-Priority: 990\n\n`).join("");

const releases: Record<string, { distro: string; apt: Record<string, string>; base?: Record<string, string> }> = pins.releases;
export type Setup = ReturnType<typeof hostSetup>;

const APT = (...args: string[]) => ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "-y", "-o", "DPkg::Lock::Timeout=600", ...args];
const APT_TIMEOUT_MS = 15 * 60_000;

/** A failed refresh is a warning, not fatal: a stale third-party source the host already had (an unrelated vendor repo) makes apt-get update exit 100, and the install fails only when a package AidenHQ needs cannot be installed. */
export async function aptUpdate(run: Exec, log: (line: string) => void): Promise<Result> {
  const r = await run(APT("update"), { timeoutMs: APT_TIMEOUT_MS });
  if (r.code !== 0) log(`apt-get update failed (exit ${r.code}, timedOut=${r.timedOut === true}): ${reason(r)}`);
  return r;
}

export function hostSetup(o: { run: Exec; paths?: Paths; log(line: string): void; tailscale?: boolean; roots?: Roots }) {
  const paths = o.paths ?? Paths;
  const roots = o.roots ?? ROOTS;
  const unitDir = join(roots.etc, "systemd", "system");
  const ok = async (argv: string[], what: string, x: { stdinFile?: string } = {}) => {
    const r = await o.run(argv, { timeoutMs: APT_TIMEOUT_MS, ...x });
    if (r.code !== 0) throw failure(what, r);
    return r;
  };
  const apt = (...args: string[]) => ok(APT(...args), `apt-get ${args[0] ?? ""}`);
  // needrestart restarts services after a library upgrade (an unattended one included): a user's systemd manager is never restarted.
  const noRestarts = () => {
    mkdirSync(join(roots.etc, "needrestart", "conf.d"), { recursive: true });
    writeFileSync(join(roots.etc, "needrestart", "conf.d", "50-aidenhq-core.conf"), "$nrconf{override_rc}{qr(^user@)} = 0;\n");
  };

  // The release line this host's own distro pins, for a run that does not need the installer's base pins.
  async function hostRelease(): Promise<{ rel: (typeof releases)[string]; codename: string; arch: string }> {
    const osr = readFileSync("/etc/os-release", "utf8");
    const get = (k: string) => new RegExp(`^${k}="?([^"\\n]*)`, "m").exec(osr)?.[1] ?? "";
    const codename = get("UBUNTU_CODENAME") || get("VERSION_CODENAME");
    const rel = releases[codename];
    if (!rel) throw new Error(`'${codename || "unknown"}' is not supported: AidenHQ's host setup supports ${Object.keys(pins.releases).join(", ")}`);
    const dpkg = await ok(["dpkg", "--print-architecture"], "reading the architecture");
    const arch = dpkg.out.trim();
    if (arch !== "amd64" && arch !== "arm64") throw new Error(`'${arch}' is not supported: amd64 and arm64 only`);
    return { rel, codename, arch };
  }

  async function codename(): Promise<{ codename: string; arch: string }> {
    const { codename, arch } = await hostRelease();
    if (codename !== "noble") throw new Error(`'${codename}' is not supported by this installer: it supports Ubuntu 24.04 (noble)`);
    return { codename, arch };
  }

  // A vendor key is trusted only when the file holds exactly one primary key, the pinned fingerprint.
  async function vendorKey(name: (typeof PIN_KEYS)[number], url: string, dest: string, dearmor: boolean) {
    const tmp = join(paths.opt, `.key-${name}`);
    mkdirSync(dirname(dest), { recursive: true });
    await ok(["curl", "-fsSL", url, "-o", tmp], `downloading the ${name} key`);
    const shown = await ok(["gpg", "--batch", "--show-keys", "--with-colons", tmp], `reading the ${name} key`);
    const fprs: string[] = [];
    let primary = false;
    for (const line of shown.out.split("\n")) {
      const f = line.split(":");
      if (f[0] === "pub") primary = true;
      else if (primary && f[0] === "fpr") {
        fprs.push(f[9] ?? "");
        primary = false;
      }
    }
    if (fprs.length !== 1 || fprs[0] !== pins.keys[name]) {
      rmSync(tmp, { force: true });
      throw new Error(`the ${name} signing key at ${url} is not exactly the pinned key ${pins.keys[name]} (found ${fprs.join(" ") || "none"}); refusing to trust it`);
    }
    if (dearmor) await ok(["gpg", "--batch", "--yes", "--dearmor", "-o", dest, tmp], `preparing the ${name} key`);
    else writeFileSync(dest, readFileSync(tmp));
    chmodSync(dest, 0o644);
    rmSync(tmp, { force: true });
  }

  async function tailscaleRepo(distro: string, cn: string) {
    await vendorKey("tailscale", `https://pkgs.tailscale.com/stable/${distro}/${cn}.noarmor.gpg`, "/usr/share/keyrings/tailscale-archive-keyring.gpg", false);
    writeFileSync("/etc/apt/sources.list.d/tailscale.list", `deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] ${pins.repos.tailscale.replace("{distro}", distro).replace("{codename}", cn)}\n`);
  }

  async function dockerRepo(rel: { distro: string }, cn: string, arch: string) {
    const repo = pins.repos.docker.replace("{distro}", rel.distro).replace("{codename}", cn);
    await vendorKey("docker", `https://download.docker.com/linux/${rel.distro}/gpg`, "/etc/apt/keyrings/docker.asc", false);
    writeFileSync("/etc/apt/sources.list.d/docker.list", `deb [arch=${arch} signed-by=/etc/apt/keyrings/docker.asc] ${repo}\n`);
  }

  return {
    /** Docker and its plugins at the host's pins, on an installed host: an update that carries newer pins applies them before it proceeds. */
    async docker(): Promise<void> {
      const { rel, codename: cn, arch } = await hostRelease();
      mkdirSync(paths.opt, { recursive: true });
      noRestarts();
      await aptUpdate(o.run, (line) => o.log(line));
      await dockerRepo(rel, cn, arch);
      await aptUpdate(o.run, (line) => o.log(line));
      await this.dockerCaps();
      await apt("install", "--allow-downgrades", "--allow-change-held-packages", ...Object.entries(rel.apt).map(([k, v]) => `${k}=${v}`));
      await ok(["apt-mark", "hold", ...Object.keys(rel.apt)], "holding the pinned packages");
    },

    /** Tailscale alone, at its pin from its pinned repository: a host installed without it that later switches to the tailnet. */
    async tailscale(): Promise<void> {
      const { codename: cn } = await codename();
      const rel = releases[cn];
      if (!rel) throw new Error(`no pins for ${cn}`);
      await tailscaleRepo(rel.distro, cn);
      await aptUpdate(o.run, (line) => o.log(line));
      await apt("install", "--allow-downgrades", "--allow-change-held-packages", `tailscale=${pins.apt.tailscale}`);
      await ok(["apt-mark", "hold", "tailscale"], "holding the tailscale pin");
    },

    /** Docker, the compose plugin, runsc and the base tools, from the pinned repositories; returns runsc's path. `base: false`
     * leaves the host's own base packages alone, so an upgrade never downgrades one the host has since updated. */
    async packages(x: { base?: boolean } = {}): Promise<string> {
      const { codename: cn, arch } = await codename();
      const rel = releases[cn];
      if (!rel) throw new Error(`no pins for ${cn}`);
      const repo = (k: keyof typeof pins.repos) => pins.repos[k].replace("{distro}", rel.distro).replace("{codename}", cn);
      mkdirSync(paths.opt, { recursive: true });
      noRestarts();
      await aptUpdate(o.run, (line) => o.log(line));
      // The base tools at the exact versions the archive offered when they were pinned (host-pins.json), like Docker and runsc below.
      if (x.base !== false) {
        if (!rel.base) throw new Error(`no base package pins for ${cn}`);
        await apt("install", "--allow-downgrades", ...Object.entries(rel.base).map(([k, v]) => `${k}=${v}`));
      }
      await dockerRepo(rel, cn, arch);
      await vendorKey("gvisor", "https://gvisor.dev/archive.key", "/usr/share/keyrings/gvisor-archive-keyring.gpg", true);
      writeFileSync("/etc/apt/sources.list.d/gvisor.list", `deb [arch=${arch} signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] ${repo("gvisor")}\n`);
      if (o.tailscale !== false) await tailscaleRepo(rel.distro, cn);
      await aptUpdate(o.run, (line) => o.log(line));
      // live-restore before the install that may restart dockerd, so a converged host keeps its containers.
      await this.dockerCaps();
      const exact = [...Object.entries(rel.apt).map(([k, v]) => `${k}=${v}`), `runsc=${pins.apt.runsc}`, ...(o.tailscale !== false ? [`tailscale=${pins.apt.tailscale}`] : [])];
      await apt("install", "--allow-downgrades", "--allow-change-held-packages", ...exact);
      await ok(["apt-mark", "hold", ...Object.keys(rel.apt), "runsc", ...(o.tailscale !== false ? ["tailscale"] : [])], "holding the pinned packages");
      await this.autoUpdates(rel.distro, cn);
      const which = await ok(["sh", "-c", "command -v runsc"], "finding runsc");
      return which.out.trim();
    },

    /** Security updates install by themselves (unattended-upgrades; the held pins stay held) and kernels from -updates through
     * the daily timer; unattended-upgrades never reboots (it cannot see the
     * kernel's running jobs): the updater reboots when /var/run/reboot-required exists and the host is idle (reboot.ts). */
    async autoUpdates(distro: string, codename: string): Promise<void> {
      const apt = join(roots.etc, "apt");
      mkdirSync(join(apt, "apt.conf.d"), { recursive: true });
      mkdirSync(join(apt, "preferences.d"), { recursive: true });
      writeFileSync(join(apt, "apt.conf.d", "20auto-upgrades"), 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n');
      writeFileSync(join(apt, "apt.conf.d", "52aidenhq-unattended"), 'Unattended-Upgrade::Automatic-Reboot "false";\n');
      const pinsText = kernelPins(distro, codename);
      writeFileSync(join(apt, "preferences.d", "52aidenhq-kernel-updates"), pinsText);
      // The timer's own view: the same lifts, then every other origin's linux* at -1 (after them: apt takes the first match).
      writeFileSync(join(apt, "aidenhq-kernel-updates.preferences"), `${pinsText}Package: linux*\nPin: release *\nPin-Priority: -1\n`);
      const script = join(paths.opt, "kernel-updates.sh");
      mkdirSync(paths.opt, { recursive: true });
      writeFileSync(script, kernelUpdatesScript, { mode: 0o755 });
      chmodSync(script, 0o755);
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "aidenhq-kernel-updates.service"), KERNEL_UPDATES_SERVICE(script));
      writeFileSync(join(unitDir, "aidenhq-kernel-updates.timer"), KERNEL_UPDATES_TIMER);
      await ok(["systemctl", "daemon-reload"], "reloading systemd");
      await ok(["systemctl", "enable", "--now", "apt-daily.timer", "apt-daily-upgrade.timer", "unattended-upgrades.service", "aidenhq-kernel-updates.timer"], "enabling automatic updates");
    },

    /** Docker's host-wide caps where daemon.json has none; reloaded, never restarted under running containers. */
    async dockerCaps(file = join(roots.etc, "docker", "daemon.json")): Promise<void> {
      mkdirSync(dirname(file), { recursive: true });
      const before = existsSync(file) ? readFileSync(file, "utf8") : "";
      const after = mergeCaps(before, buildCacheCeilingGb(diskBytesAt(dataRootOf(before))));
      if (after === before) return;
      writeFileSync(file, after, { mode: existsSync(file) ? undefined : 0o600 });
      const active = (await o.run(["systemctl", "is-active", "--quiet", "docker"])).code === 0;
      if (active) await ok(["systemctl", "reload", "docker"], "reloading docker");
    },

    /** The directories, owned by the containers' uid where a container writes. */
    dirs(): void {
      for (const d of [paths.opt, paths.data, paths.dumps, paths.run, `${paths.run}/updater`, `${paths.data}/postgres`, `${paths.data}/kernel`, `${paths.data}/caddy`, `${paths.data}/launcher`]) mkdirSync(d, { recursive: true });
      chmodSync(paths.dumps, 0o700);
      // The kernel reads and writes its own state, and the updater's socket lives in a directory it may enter and no one else.
      for (const d of [`${paths.data}/kernel`]) chownSync(d, UID, UID);
      // The launcher's control key: made once, read by the launcher (root) and, read-only, by the kernel (group uid).
      const key = `${paths.data}/launcher/key`;
      if (!existsSync(key)) writeFileSync(key, `${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}\n`, { mode: 0o640 });
      chownSync(key, 0, UID);
      chmodSync(key, 0o640);
      chownSync(`${paths.run}/updater`, 0, UID);
      chmodSync(`${paths.run}/updater`, 0o750);
    },

    /** After a cutover's commit point: Docker stops requiring the retired legacy install's vault (its own drop-in). */
    async dropLegacyVaultRequirement(): Promise<void> {
      rmSync(join(unitDir, "docker.service.d", "aidenhq-vault.conf"), { force: true });
      await ok(["systemctl", "daemon-reload"], "reloading systemd");
    },

    /** The updater's own unit: installed, enabled and started (it replaces this process on a rerun). */
    async unit(bin: string, start: boolean): Promise<void> {
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "aidenhq-updater.service"), UPDATER_UNIT(bin));
      await ok(["systemctl", "daemon-reload"], "reloading systemd");
      await ok(["systemctl", "enable", "aidenhq-updater.service"], "enabling the updater");
      // A restart, not `enable --now`: a running service keeps the binary it started from, and an install may have just replaced it.
      if (start) await ok(["systemctl", "restart", "aidenhq-updater.service"], "starting the updater");
    },

    async removeUnit(): Promise<void> {
      // A migrated tailnet install's apps node (apps-node.ts) goes with it: it only redirects to this install's app doors.
      for (const unit of ["aidenhq-updater.service", APPS_NODE_UNIT]) {
        await o.run(["systemctl", "disable", "--now", unit]);
        rmSync(join(unitDir, unit), { force: true });
      }
      await o.run(["systemctl", "daemon-reload"]);
    },
  };
}

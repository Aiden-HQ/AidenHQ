// The host half of `aidenhq-updater install` (plan p7 Task 6): packages from their vendors' apt repositories at the exact versions in
// host-pins.json (each signing key trusted only when the downloaded file holds exactly the pinned fingerprint), Docker's daemon
// caps, runsc, the encrypted vault (gocryptfs, its password sealed to the TPM or a host key) and the two systemd units. Every step
// is idempotent and throws on failure; a rerun converges.
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildCacheCeilingGb, dataRootOf, diskBytesAt, mergeCaps } from "./daemon.ts";
import { Paths, UID } from "./compose.ts";
import { type Exec } from "./host.ts";
import pins from "./host-pins.json" with { type: "json" };
import kernelUpdatesScript from "./kernel-updates.sh" with { type: "text" };

const PIN_KEYS = ["docker", "tailscale", "gvisor"] as const;
/** The new core's vault unit. Every name it writes is its own (`aidenhq-core-vault*`), never legacy's `aidenhq-vault*`: a cutover lays
 * the new core out beside a running legacy install, whose vault unit, sealed password and Docker drop-in must stay as they are. */
const VAULT_SERVICE = "aidenhq-core-vault.service";
/** Where the setup writes: `etc` for /etc, `home` for root's home, `run` for the tmpfs the vault's password passes through (tests
 * point each at a temp dir). */
type Roots = { etc: string; home: string; run: string };
const ROOTS: Roots = { etc: "/etc", home: "/root", run: "/run" };

const VAULT_UNIT = (p: Paths, sealed: string) => `# AidenHQ secret vault: the plaintext view of the encrypted secrets (gocryptfs) at ${p.secrets}, owned by uid ${UID}.
[Unit]
Description=AidenHQ secret vault (gocryptfs view of ${p.secrets})
After=local-fs.target
Before=docker.service

[Service]
Type=simple
LoadCredentialEncrypted=vault-pass:${sealed}
ExecStart=/usr/bin/gocryptfs -fg -allow_other -force_owner ${UID}:${UID} -passfile \${CREDENTIALS_DIRECTORY}/vault-pass ${p.data}/vault.enc ${p.secrets}
ExecStartPost=/usr/bin/timeout 30 /bin/sh -c 'until /usr/bin/mountpoint -q ${p.secrets}; do sleep 0.2; done'
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
const DOCKER_NEEDS_VAULT = `# No container starts without its secrets.\n[Unit]\nRequires=${VAULT_SERVICE}\nAfter=${VAULT_SERVICE}\n`;
const UPDATER_UNIT = (bin: string) => `# The host program that installs, verifies and updates AidenHQ.
[Unit]
Description=AidenHQ updater
After=docker.service ${VAULT_SERVICE}
Requires=docker.service

[Service]
Type=simple
ExecStart=${bin} serve
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`;

// Kernel packages from the distro's -updates pocket, daily, and the kernels they supersede pruned (kernel-updates.sh, a copy of
// legacy's ops/vm one, says why a timer and not unattended-upgrades). Reboots stay manual.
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

class SkipInit extends Error {}
const releases: Record<string, { distro: string; apt: Record<string, string>; base?: Record<string, string> }> = pins.releases;
export type Setup = ReturnType<typeof hostSetup>;

export function hostSetup(o: { run: Exec; paths?: Paths; log(line: string): void; tailscale?: boolean; mirror?: string; roots?: Roots; own?(path: string): void }) {
  const paths = o.paths ?? Paths;
  const roots = o.roots ?? ROOTS;
  const own = o.own ?? ((p: string) => { if (process.getuid?.() === 0) chownSync(p, UID, UID); });
  const sealed = join(roots.etc, "credstore.encrypted", "aidenhq-core-vault");
  const recovery = join(roots.home, "aidenhq-core-vault-recovery.txt");
  const unitDir = join(roots.etc, "systemd", "system");
  const ok = async (argv: string[], what: string, x: { stdinFile?: string } = {}) => {
    const r = await o.run(argv, { timeoutMs: 15 * 60_000, ...x });
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 400)}`);
    return r;
  };
  const apt = (...args: string[]) => ok(["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "-y", ...args], `apt-get ${args[0] ?? ""}`);
  // needrestart restarts services after a library upgrade (an unattended one included): the vault's gocryptfs links OpenSSL and
  // Docker requires the vault, so a restart would end every container; a user's systemd manager is never restarted either.
  // Written before setup's first apt call and again with the vault (a cutover runs no package step).
  const noRestarts = () => {
    mkdirSync(join(roots.etc, "needrestart", "conf.d"), { recursive: true });
    writeFileSync(join(roots.etc, "needrestart", "conf.d", "50-aidenhq-core.conf"), "$nrconf{override_rc}{qr(^aidenhq-core-vault)} = 0;\n$nrconf{override_rc}{qr(^user@)} = 0;\n");
  };
  // Docker requires the vault: no container starts without its secrets.
  const dockerNeedsVault = async () => {
    mkdirSync(join(unitDir, "docker.service.d"), { recursive: true });
    writeFileSync(join(unitDir, "docker.service.d", "aidenhq-core-vault.conf"), DOCKER_NEEDS_VAULT);
    await ok(["systemctl", "daemon-reload"], "reloading systemd");
  };

  async function codename(): Promise<{ codename: string; arch: string }> {
    const osr = readFileSync("/etc/os-release", "utf8");
    const get = (k: string) => new RegExp(`^${k}="?([^"\\n]*)`, "m").exec(osr)?.[1] ?? "";
    const name = get("UBUNTU_CODENAME") || get("VERSION_CODENAME");
    if (name !== "noble") throw new Error(`'${name || "unknown"}' is not supported by this installer: it supports Ubuntu 24.04 (noble) (systemd-creds, which seals the vault password, needs systemd 250 or later)`);
    if (!(name in pins.releases)) throw new Error(`'${name || "unknown"}' is not supported: AidenHQ's host setup supports ${Object.keys(pins.releases).join(", ")}`);
    const dpkg = await ok(["dpkg", "--print-architecture"], "reading the architecture");
    const arch = dpkg.out.trim();
    if (arch !== "amd64" && arch !== "arm64") throw new Error(`'${arch}' is not supported: amd64 and arm64 only`);
    return { codename: name, arch };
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

  return {
    /** Docker, the compose plugin, runsc and the base tools, from the pinned repositories; returns runsc's path. */
    async packages(): Promise<string> {
      const { codename: cn, arch } = await codename();
      const rel = releases[cn];
      if (!rel) throw new Error(`no pins for ${cn}`);
      const repo = (k: keyof typeof pins.repos) => pins.repos[k].replace("{distro}", rel.distro).replace("{codename}", cn);
      mkdirSync(paths.opt, { recursive: true });
      noRestarts();
      // Offline (`--mirror`): no apt source and no vendor key can be reached, so the pinned packages must already be installed.
      if (o.mirror) {
        // Docker, runsc and tailscale at the pinned versions; the base tools in any version. A held package ("hi") counts as installed.
        const wanted: [string, string | null][] = [...Object.keys(rel.base ?? {}).map((k): [string, null] => [k, null]), ...Object.entries(rel.apt), ["runsc", pins.apt.runsc]];
        if (o.tailscale !== false) wanted.push(["tailscale", pins.apt.tailscale]);
        const missing: string[] = [];
        for (const [pkg, version] of wanted) {
          const r = await o.run(["dpkg-query", "-W", "-f", "${db:Status-Abbrev}|${Version}", pkg]);
          const [status = "", have = ""] = r.out.trim().split("|");
          if (!/^[ih]i/.test(status) || (version !== null && have !== version)) missing.push(version ? `${pkg}=${version}` : pkg);
        }
        if (missing.length) throw new Error(`an offline install needs these packages installed first, at these versions (no apt source is reachable): ${missing.join(", ")}`);
        // The holds the online path applies, so a later apt update never replaces a pinned package.
        await ok(["apt-mark", "hold", ...Object.keys(rel.apt), "runsc", ...(o.tailscale !== false ? ["tailscale"] : [])], "holding the pinned packages");
        await this.autoUpdates(rel.distro, cn);
        return (await ok(["sh", "-c", "command -v runsc"], "finding runsc")).out.trim();
      }
      await apt("update");
      // The base tools at the exact versions the archive offered when they were pinned (host-pins.json), like Docker and runsc below.
      if (!rel.base) throw new Error(`no base package pins for ${cn}`);
      await apt("install", "--allow-downgrades", ...Object.entries(rel.base).map(([k, v]) => `${k}=${v}`));
      await vendorKey("docker", `https://download.docker.com/linux/${rel.distro}/gpg`, "/etc/apt/keyrings/docker.asc", false);
      writeFileSync("/etc/apt/sources.list.d/docker.list", `deb [arch=${arch} signed-by=/etc/apt/keyrings/docker.asc] ${repo("docker")}\n`);
      await vendorKey("gvisor", "https://gvisor.dev/archive.key", "/usr/share/keyrings/gvisor-archive-keyring.gpg", true);
      writeFileSync("/etc/apt/sources.list.d/gvisor.list", `deb [arch=${arch} signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] ${repo("gvisor")}\n`);
      if (o.tailscale !== false) {
        await vendorKey("tailscale", `https://pkgs.tailscale.com/stable/${rel.distro}/${cn}.noarmor.gpg`, "/usr/share/keyrings/tailscale-archive-keyring.gpg", false);
        writeFileSync("/etc/apt/sources.list.d/tailscale.list", `deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] ${repo("tailscale")}\n`);
      }
      await apt("update");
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
     * the daily timer; the host never reboots on its own: the owner reboots when /var/run/reboot-required exists. */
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

    /** One time: the encrypted vault. Its password is sealed (TPM2 when present, else a host key) and never printed; the recovery key
     * goes only to a root-only file. A rerun on an initialised vault only makes sure the unit runs. */
    /** `docker: false` (a cutover, before its commit point) leaves Docker's unit alone: legacy's containers must not come to
     * depend on the new vault; `dockerNeedsVault` adds that at reopen. */
    async vault(v: { docker?: boolean } = {}): Promise<{ created: boolean; sealed: "tpm2" | "host" | null }> {
      const cipher = `${paths.data}/vault.enc`;
      // The one-time cipher initialisation is separate from the steps that finish and verify the mount, so a rerun after an interruption
      // (power lost between the two) converges without recreating the vault.
      const initialise = !existsSync(join(cipher, "gocryptfs.conf"));
      const tpm = initialise && (await o.run(["systemd-creds", "has-tpm2"])).out.split("\n")[0]?.trim() === "yes";
      const key = tpm ? "tpm2" : "host";
      const tmp = join(roots.run, "aidenhq-core-vault-init");
      if (initialise) mkdirSync(tmp, { recursive: true, mode: 0o700 });
      try {
        if (!initialise) throw new SkipInit();
        const pass = join(tmp, "pass");
        writeFileSync(pass, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"), { mode: 0o600 });
        mkdirSync(dirname(sealed), { recursive: true, mode: 0o700 });
        await ok(["systemd-creds", "encrypt", `--with-key=${key}`, "--tpm2-pcrs=", "--name=vault-pass", pass, sealed], "sealing the vault password");
        chmodSync(sealed, 0o600);
        mkdirSync(cipher, { recursive: true, mode: 0o700 });
        await ok(["gocryptfs", "-init", "-q", "-passfile", pass, cipher], "creating the encrypted folder");
        // gocryptfs-xray reads the password from stdin; the recovery key goes only to a root-only file.
        const xray = await ok(["gocryptfs-xray", "-dumpmasterkey", join(cipher, "gocryptfs.conf")], "deriving the recovery key", { stdinFile: pass });
        if (xray.out.replace(/\s/g, "").length !== 64) throw new Error("the recovery key has an unexpected length");
        writeFileSync(recovery, xray.out, { mode: 0o600 });
        o.log(`Vault recovery key: ${recovery}. Store it, then: sudo shred -u ${recovery}`);
      } catch (e) {
        if (!(e instanceof SkipInit)) throw e;
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      // gocryptfs creates entries with its caller's credentials, so uid 10001 needs the cipher folder: own it on every run (a rerun converges).
      own(cipher);
      mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
      noRestarts();
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, VAULT_SERVICE), VAULT_UNIT(paths, sealed));
      if (v.docker !== false) await dockerNeedsVault();
      else await ok(["systemctl", "daemon-reload"], "reloading systemd");
      await ok(["systemctl", "enable", "--now", VAULT_SERVICE], "starting the vault");
      if (!(await o.run(["mountpoint", "-q", paths.secrets])).code) return { created: initialise, sealed: initialise ? key : null };
      throw new Error(`the vault did not mount at ${paths.secrets}`);
    },

    dockerNeedsVault,

    /** After a cutover's commit point: Docker stops requiring the retired legacy install's vault (its own drop-in). */
    async dropLegacyVaultRequirement(): Promise<void> {
      rmSync(join(unitDir, "docker.service.d", "aidenhq-vault.conf"), { force: true });
      await ok(["systemctl", "daemon-reload"], "reloading systemd");
    },

    /** The updater's own unit: installed, enabled and started (it replaces this process on a rerun). */
    async unit(bin: string, start: boolean): Promise<void> {
      writeFileSync(join(unitDir, "aidenhq-updater.service"), UPDATER_UNIT(bin));
      await ok(["systemctl", "daemon-reload"], "reloading systemd");
      await ok(["systemctl", "enable", "aidenhq-updater.service"], "enabling the updater");
      // A restart, not `enable --now`: a running service keeps the binary it started from, and an install may have just replaced it.
      if (start) await ok(["systemctl", "restart", "aidenhq-updater.service"], "starting the updater");
    },

    async removeUnit(): Promise<void> {
      await o.run(["systemctl", "disable", "--now", "aidenhq-updater.service"]);
      rmSync(join(unitDir, "aidenhq-updater.service"), { force: true });
      await o.run(["systemctl", "daemon-reload"]);
    },
  };
}

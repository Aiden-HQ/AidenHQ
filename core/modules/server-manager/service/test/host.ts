// A stand-in host for the service tests: the transport's `run` seam answering a recorded fixture's sections (and the write path's exact-list
// simulation, dpkg and units), so the API runs end to end with no host, and every command it was asked is on record.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
export const PEM_HEAD = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ");
export const PEM_END = ["-----END", "OPENSSH", "PRIVATE KEY-----"].join(" ");
export const KEY = `${PEM_HEAD}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB\n${PEM_END}\n`;
export const PIN = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export function sections(name: string) {
  const parts = new Map<string, string>();
  let key = "";
  for (const line of readFileSync(join(fixtures, `${name}.txt`), "utf8").split("\n")) {
    const m = /^### (.*)$/.exec(line);
    if (m) { key = m[1]!; parts.set(key, ""); continue; }
    if (key) parts.set(key, `${parts.get(key)}${line}\n`);
  }
  return (k: string) => (parts.get(k) ?? "").trim();
}

/** The reboot state the stand-in host answers: libc6 asked for it, and kernel 6.8.0-49 is installed but not running yet. */
export const REBOOT_STATE = {
  boot_id: sections("ubuntu-lts")("boot id"), kernel: "6.8.0-48-generic",
  kernel_awaiting: "linux-image-6.8.0-49-generic=6.8.0-49.50",
  reboot_pkgs: [{ name: "libc6", version: "2.39-0ubuntu8.5" }],
};

/** A stand-in ssh over the recorded fixture, with the answers the write path asks for (the exact-list simulation, dpkg, units). */
export function fakeHost(i: { simulate?: string; estimate?: string; audit?: string; auditCode?: number; auditErr?: string; bootId?: string; units?: string; ua?: string; uaCode?: number; uaErr?: string; disk?: string; rebootPkgs?: string; installed?: string; lockBusy?: boolean; rebootLockBusy?: boolean; aptLock?: boolean; installedSeq?: string[]; fixture?: string; noBootDisk?: boolean; dropAfterOpen?: boolean; unitsFailAfterInstall?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sm-exec-"));
  mkdirSync(join(root, "tmp"));
  mkdirSync(join(root, "state"), { recursive: true });
  const g = sections(i.fixture ?? "ubuntu-lts");
  const exact: Record<string, { out?: string; code?: number | undefined; err?: string | undefined }> = {
    true: { code: 0 },
    "cat /etc/os-release": { out: g("os-release") },
    "apt-get -s upgrade": i.fixture === "unsupported" ? { code: 100 } : { out: g("apt-get -s upgrade") },
    "apt-mark showhold": { out: g("apt-mark showhold") },
    "cat /proc/sys/kernel/random/boot_id": { out: i.bootId ?? g("boot id") },
    "uname -r": { out: "6.8.0-48-generic" },
    "test -f /var/run/reboot-required": { code: 0 },
    "cat /var/run/reboot-required.pkgs": { out: i.rebootPkgs ?? "libc6\n" },
    "dpkg-query -W": { out: i.installed ?? "libc6\t2.39-0ubuntu8.5\nopenssl\t3.0.13-0ubuntu3.4\nlinux-image-6.8.0-49-generic\t6.8.0-49.50\n" },
    "apt-config dump": { out: i.ua === "enabled" ? g("apt-config dump") : "" },
    "systemctl is-enabled apt-daily-upgrade.timer": { out: "enabled" },
    "systemctl is-active apt-daily-upgrade.timer": { out: "active" },
    "systemctl is-enabled unattended-upgrades": { out: i.ua ?? "disabled", code: i.uaCode, err: i.uaErr },
    "dpkg --audit": { out: i.audit ?? "", code: i.auditCode, err: i.auditErr },
    // apt's own fcntl lock, which flock cannot see: only lslocks shows it.
    "sudo -n lslocks -n -r -o PATH": { out: i.aptLock ? "/run/systemd/x\n/var/lib/dpkg/lock-frontend\n" : "/run/systemd/x\n" },
  };
  const prefixes: [string, { out: string; code?: number; err?: string }][] = [
    ["systemctl list-units", { out: i.units ?? g("systemctl list-units --type=service --state=running --no-legend --plain") }],
    ["sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -s install", { out: i.simulate ?? g("apt-get -s install --only-upgrade libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4") }],
    // The estimate is its own `--print-uris` read: the fixture's is real apt 2.8.4 output. `null` proves the refusal path.
    ["sudo -n env LC_ALL=C LANG=C LANGUAGE=C DEBIAN_FRONTEND=noninteractive apt-get --print-uris install", { out: i.estimate ?? g("apt-get --print-uris install --only-upgrade libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4") }],
    ["sudo -n apt-get update", { out: "" }],
    ["sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install", { out: "Setting up libc6...\nSetting up openssl...\n" }],
    ["df ", { out: i.disk ?? "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 41152736 1 18432000 7% /\n/dev/vda2 1523248 1 1430080 1% /boot" }],
    ["systemctl show", { out: "Sun 2026-11-23 04:31:02 UTC" }],
  ];
  const log: { cmd: string; key: boolean }[] = [];
  let installedReads = 0, rebootNeeded = true;
  const out = (text: string) => ({ code: 0, stdout: text.endsWith("\n") ? text : `${text}\n`, stderr: "" });
  const fail = (code: number, stderr: string) => ({ code, stdout: "", stderr: `${stderr}\n` });
  // The stand-in ssh, in process: the same answers a recorded host gives, every command on record, no process per command.
  const ssh = async (args: string[]) => {
    const pinned = args.find((a) => a.startsWith("UserKnownHostsFile="))?.split("=")[1];
    if (pinned && !existsSync(pinned)) writeFileSync(pinned, "host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
    const at = args.findIndex((a) => a.includes("@"));
    const raw = args.slice(at + 1).join(" ");
    // The dpkg lock guard is stripped for the lookup only, so every expected command below is the same words it was.
    const cmd = raw.split("flock -w 600 -x /var/lib/dpkg/lock-frontend ").join("").split("sudo -n flock --verbose -n -x /var/lib/dpkg/lock-frontend ").join("");
    log.push({ cmd: raw, key: args.includes("-i") });
    // The install has run once the log holds its command: a read of the units after that fails, as a dropped connection would.
    if (i.unitsFailAfterInstall && cmd.startsWith("systemctl list-units") && log.some((c) => c.cmd.includes("apt-get install"))) return fail(255, "Connection reset by peer");
    if (!rebootNeeded && cmd === "test -f /var/run/reboot-required") return fail(1, "");
    if (!rebootNeeded && cmd === "cat /var/run/reboot-required.pkgs") return out("");
    if (i.noBootDisk && cmd === "df -Pk /boot") return fail(1, "df: /boot: No such file or directory");
    if (i.dropAfterOpen && cmd !== "true" && !cmd.includes("os-release")) return fail(255, "Connection reset by peer");
    if (i.lockBusy && raw.startsWith("sudo -n flock --verbose -n -x /var/lib/dpkg/lock-frontend ")) return fail(1, "flock: failed to get lock");
    if (i.rebootLockBusy && cmd === "systemctl reboot") return fail(1, "flock: failed to get lock");
    if (i.installedSeq && cmd === "dpkg-query -W") return out(i.installedSeq[Math.min(installedReads++, i.installedSeq.length - 1)]!);
    const answer = exact[cmd] ?? (prefixes.find((p) => cmd.startsWith(p[0])) ?? [])[1];
    if (!answer) return fail(127, `unexpected ${cmd}`);
    return { code: answer.code ?? 0, stdout: answer.code === undefined ? out(answer.out ?? "").stdout : "", stderr: answer.err ?? "" };
  };
  const keygen = async (args: string[]) => {
    try { if (!readFileSync(args[args.length - 1]!, "utf8").trim()) return fail(1, ""); } catch { return fail(1, ""); }
    return out(`256 ${PIN} host (ED25519)`);
  };
  const run = (bin: "ssh" | "ssh-keygen", args: string[]) => (bin === "ssh" ? ssh(args) : keygen(args));
  const read = () => [...log];
  const reset = () => { log.length = 0; installedReads = 0; };
  return { root, read, reset, setRebootNeeded: (needed: boolean) => { rebootNeeded = needed; }, transport: { config: { stateDir: join(root, "state"), tmpDir: join(root, "tmp"), env: {} }, run } };
}


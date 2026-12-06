import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SEED = process.env.AIDENHQ_HOME_SEED ?? "/etc/aidenhq/home";
const NSS_LIBS = ["/usr/lib/aarch64-linux-gnu/libnss_wrapper.so", "/usr/lib/x86_64-linux-gnu/libnss_wrapper.so", "/usr/lib/libnss_wrapper.so"];

// A box runs as the launcher's uid, which has no passwd entry (initdb, ssh and many tools refuse that). libnss-wrapper gives this
// uid a name for every child the runner starts.
export function ensureIdentity(home: string) {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const known = readFileSync("/etc/passwd", "utf8").split("\n").some((l) => l.split(":")[2] === String(uid));
  if (known) return;
  const lib = NSS_LIBS.find((p) => existsSync(p));
  if (!lib) throw new Error(`uid ${uid} has no passwd entry and libnss-wrapper is not installed`);
  const dir = join(home, ".aidenhq-nss");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "passwd"), `root:x:0:0:root:/root:/bin/sh\naidenhq:x:${uid}:${gid}:AidenHQ:${home}:/bin/bash\n`);
  writeFileSync(join(dir, "group"), `root:x:0:\naidenhq:x:${gid}:\n`);
  process.env.NSS_WRAPPER_PASSWD = join(dir, "passwd");
  process.env.NSS_WRAPPER_GROUP = join(dir, "group");
  process.env.LD_PRELOAD = [lib, process.env.LD_PRELOAD].filter(Boolean).join(":");
}

// The package-age and exact-pin defaults the image keeps for npm, bun and pnpm: each file missing from HOME is copied in before any
// repo command, never over one the session (or a parked workspace) already has.
export function seedHome(home: string) {
  if (!existsSync(SEED)) return;
  mkdirSync(home, { recursive: true });
  cpSync(SEED, home, { recursive: true, force: false, errorOnExist: false });
}

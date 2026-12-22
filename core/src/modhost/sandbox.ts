import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync } from "node:fs";

// What a worker process sees: the Bun binary, the system libraries, its bundles read-only and its socket directory.
type SandboxRun = { env: Record<string, string>; argv: string[]; ro: { from: string; to: string }[]; rw: { from: string; to: string }[]; memoryBytes: number };
export type Sandbox = {
  kind: "bwrap" | "dev";
  // A third-party worker or build runs only where the sandbox is real.
  untrustedOk: boolean;
  // Where a bound path appears to the process: its sandbox path, or the host path where nothing is remapped.
  at(b: { from: string; to: string }): string;
  spawnArgs(r: SandboxRun): { argv: string[]; env: Record<string, string> };
  // What status shows: the kind and, for bubblewrap, the argv form its probe chose.
  describe(): string;
};

// `standard` is bwrap with every namespace unshared (a bare host, or CI with the bwrap AppArmor profile). `gvisor` is for
// a box under runsc: there bwrap cannot unshare the network or cgroup namespace, so an outer `unshare -Urn` leaves the
// worker with no network and bwrap unshares the rest.
type BwrapForm = "standard" | "gvisor";
const UNSHARE = "/usr/bin/unshare";

// The first form whose probe starts a sandbox (standard first); otherwise both errors.
function chooseForm(probe: (form: BwrapForm) => string | null): { form: BwrapForm } | { error: string } {
  const first = probe("standard");
  if (first === null) return { form: "standard" };
  const second = probe("gvisor");
  return second === null ? { form: "gvisor" } : { error: `standard form: ${first}; gVisor form: ${second}` };
}

const SYSTEM = ["/usr", "/lib", "/lib64", "/bin", "/sbin"];
const PRLIMIT = "/usr/bin/prlimit";
export const GIB = 1024 ** 3;

// The one implementation: bubblewrap with every namespace unshared (no network), a cleared environment, a fresh /tmp
// and its own /proc, so neither the vault, the kernel's data directory nor the kernel's /proc is in view. A new user
// namespace isolates RLIMIT_NPROC on Linux, but gVisor counts every task of the uid across the box, so the cap must
// leave headroom above the box's own threads.
export function bwrapSandbox(o: { bwrap?: string; probe?: (argv: string[]) => string | null } = {}): Sandbox & { choice(): { form: BwrapForm } | { error: string } } {
  const bwrap = o.bwrap ?? "/usr/bin/bwrap";
  const probe = o.probe ?? ((argv: string[]) => {
    const r = spawnSync(argv[0] ?? "", argv.slice(1), { env: {}, encoding: "utf8", timeout: 10_000 });
    return r.status === 0 ? null : (r.stderr || r.error?.message || `exit ${String(r.status)}`).trim();
  });
  const system = SYSTEM.filter((p) => existsSync(p)).flatMap((p) => {
    const st = lstatSync(p);
    return st.isSymbolicLink() ? ["--symlink", readlinkSync(p), p] : ["--ro-bind", p, p];
  });
  const argvFor = (form: BwrapForm, r: SandboxRun): string[] => {
      const binds = [...r.ro.flatMap((b) => ["--ro-bind", b.from, b.to]), ...r.rw.flatMap((b) => ["--bind", b.from, b.to])];
      const env = Object.entries(r.env).flatMap(([k, v]) => ["--setenv", k, v]);
      return [
        ...(form === "gvisor" ? [UNSHARE, "-Urn", bwrap, "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts"] : [bwrap, "--unshare-all"]),
        "--die-with-parent", "--new-session", "--clearenv", ...env, ...system, ...binds,
        "--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev", "--chdir", "/tmp",
        PRLIMIT, "--nproc=512", "--nofile=256", `--as=${r.memoryBytes}`, "--", ...r.argv,
      ];
  };
  // The form is probed once, on the first spawn, and every later spawn uses it.
  let chosen: ReturnType<typeof chooseForm> | undefined;
  const choice = () => (chosen ??= chooseForm((form) => probe(argvFor(form, { env: {}, argv: ["/usr/bin/true"], ro: [], rw: [], memoryBytes: GIB }))));
  return {
    kind: "bwrap",
    untrustedOk: true,
    at: (b) => b.to,
    choice,
    describe: () => {
      const c = choice();
      return "form" in c ? `bwrap (${c.form})` : "bwrap (unavailable)";
    },
    spawnArgs(r) {
      const c = choice();
      return { argv: argvFor("form" in c ? c.form : "standard", r), env: {} };
    },
  };
}

/** Runs one system tool (`pdftotext`) in the sandbox with a cleared environment and no mounts: its stdin and stdout are all it has. */
export type IsolatedRun = (tool: string, args: string[]) => { argv: string[]; env: Record<string, string> };

/** The sandbox the kernel runs poppler in (untrusted attachments), or null where there is none (never on a kernel host). */
export function isolatedRunner(platform = process.platform): IsolatedRun | null {
  const d = detectSandbox(platform);
  if ("unavailable" in d) return null;
  const s = d.sandbox;
  return (tool, args) => {
    const run = s.spawnArgs({ env: {}, argv: [s.kind === "bwrap" ? `/usr/bin/${tool}` : tool, ...args], ro: [], rw: [], memoryBytes: 2 * GIB });
    // The development sandbox runs the host's own binary, found on the host's PATH.
    return s.kind === "bwrap" ? run : { argv: run.argv, env: { ...run.env, PATH: process.env["PATH"] ?? "/usr/bin:/bin" } };
  };
}

// macOS is a development host only: the official worker runs unsandboxed with a cleared environment and third-party
// code is refused.
export function devSandbox(): Sandbox {
  return {
    kind: "dev",
    untrustedOk: false,
    describe: () => "dev (unsandboxed)",
    at: (b) => b.from,
    spawnArgs: (r) => ({ argv: r.argv, env: { ...r.env, PATH: "/usr/bin:/bin" } }),
  };
}

// Linux needs a working bwrap and prlimit, or no module code runs at all; there is no unsandboxed fallback. The answer is the
// host's, so it is probed once per process: every module host and isolated runner after the first reuses it.
const detected = new Map<string, { sandbox: Sandbox } | { unavailable: string }>();
export function detectSandbox(platform = process.platform): { sandbox: Sandbox } | { unavailable: string } {
  let d = detected.get(platform);
  if (!d) detected.set(platform, (d = probeSandbox(platform)));
  return d;
}

function probeSandbox(platform: string): { sandbox: Sandbox } | { unavailable: string } {
  if (platform === "darwin") return { sandbox: devSandbox() };
  if (platform !== "linux") return { unavailable: `module workers need Linux with bubblewrap (this is ${platform})` };
  if (!existsSync(PRLIMIT)) return { unavailable: `${PRLIMIT} is missing (install util-linux)` };
  const s = bwrapSandbox();
  const c = s.choice();
  if ("error" in c) return { unavailable: `bubblewrap cannot start a sandbox: ${c.error}` };
  return { sandbox: s };
}

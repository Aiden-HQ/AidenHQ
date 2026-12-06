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
};

const SYSTEM = ["/usr", "/lib", "/lib64", "/bin", "/sbin"];
const PRLIMIT = "/usr/bin/prlimit";
export const GIB = 1024 ** 3;

// The one implementation: bubblewrap with every namespace unshared (no network), a cleared environment, a fresh /tmp
// and its own /proc, so neither the vault, the kernel's data directory nor the kernel's /proc is in view. The limits
// are set inside the new user namespace, where the host user's other processes don't count against them.
export function bwrapSandbox(o: { bwrap?: string } = {}): Sandbox {
  const bwrap = o.bwrap ?? "/usr/bin/bwrap";
  const system = SYSTEM.filter((p) => existsSync(p)).flatMap((p) => {
    const st = lstatSync(p);
    return st.isSymbolicLink() ? ["--symlink", readlinkSync(p), p] : ["--ro-bind", p, p];
  });
  return {
    kind: "bwrap",
    untrustedOk: true,
    at: (b) => b.to,
    spawnArgs(r) {
      const binds = [...r.ro.flatMap((b) => ["--ro-bind", b.from, b.to]), ...r.rw.flatMap((b) => ["--bind", b.from, b.to])];
      const env = Object.entries(r.env).flatMap(([k, v]) => ["--setenv", k, v]);
      return {
        argv: [
          bwrap, "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", ...env, ...system, ...binds,
          "--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev", "--chdir", "/tmp",
          PRLIMIT, "--nproc=64", "--nofile=256", `--as=${r.memoryBytes}`, "--", ...r.argv,
        ],
        env: {},
      };
    },
  };
}

// macOS is a development host only: the official worker runs unsandboxed with a cleared environment and third-party
// code is refused.
export function devSandbox(): Sandbox {
  return {
    kind: "dev",
    untrustedOk: false,
    at: (b) => b.from,
    spawnArgs: (r) => ({ argv: r.argv, env: { ...r.env, PATH: "/usr/bin:/bin" } }),
  };
}

// Linux needs a working bwrap and prlimit, or no module code runs at all; there is no unsandboxed fallback.
export function detectSandbox(platform = process.platform): { sandbox: Sandbox } | { unavailable: string } {
  if (platform === "darwin") return { sandbox: devSandbox() };
  if (platform !== "linux") return { unavailable: `module workers need Linux with bubblewrap (this is ${platform})` };
  if (!existsSync(PRLIMIT)) return { unavailable: `${PRLIMIT} is missing (install util-linux)` };
  const s = bwrapSandbox();
  const probe = s.spawnArgs({ env: {}, argv: ["/usr/bin/true"], ro: [], rw: [], memoryBytes: GIB });
  const r = spawnSync(probe.argv[0] ?? "", probe.argv.slice(1), { env: probe.env, encoding: "utf8", timeout: 10_000 });
  if (r.status !== 0) return { unavailable: `bubblewrap cannot start a sandbox: ${(r.stderr || r.error?.message || `exit ${String(r.status)}`).trim()}` };
  return { sandbox: s };
}

// Docker's daemon.json as the updater writes it (phase 7 owns it; legacy ops/vm/setup.sh's `daemon_merge` stays as it is). The merge
// is key by key and idempotent. The runsc runtime runs with `--overlay2=none`: its default overlay grows runtime memory from 61 MB to
// 1.2 GB on a 200k-file write (phase 6 spike S1), and the flag applies to every runsc container on the host.
export const RUNSC_ARGS = ["--overlay2=none"];

// `--overlay2=x` and the split `--overlay2 x` both go, value included, so no orphaned value is left to read as a command.
function withoutOverlay(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--overlay2") i++;
    else if (!a.startsWith("--overlay2=")) out.push(a);
  }
  return out;
}

/** The merged file text, or the same text when nothing changes. `existing` is the current file ("" when absent). */
export function mergeDaemon(existing: string, runscPath: string): string {
  const doc: unknown = existing.trim() ? JSON.parse(existing) : {};
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Error("daemon.json is not a JSON object");
  const cfg: Record<string, unknown> = { ...doc };
  const runtimes = typeof cfg.runtimes === "object" && cfg.runtimes !== null && !Array.isArray(cfg.runtimes) ? { ...cfg.runtimes } : {};
  const prior: Record<string, unknown> = "runsc" in runtimes && typeof runtimes.runsc === "object" && runtimes.runsc !== null ? { ...runtimes.runsc } : {};
  // Other runtime arguments the operator set stay; only the overlay option is set.
  const args = Array.isArray(prior.runtimeArgs) ? withoutOverlay(prior.runtimeArgs.filter((a): a is string => typeof a === "string")) : [];
  const runsc: Record<string, unknown> = { ...prior, path: runscPath, runtimeArgs: [...args, ...RUNSC_ARGS] };
  const text = `${JSON.stringify({ ...cfg, runtimes: { ...runtimes, runsc } }, null, 2)}\n`;
  return text === existing ? existing : text;
}

/** The host-wide Docker caps an install sets only where `daemon.json` has none: live-restore (containers survive a daemon restart)
 * and a build-cache cap. An operator's own value is never replaced. */
export function mergeCaps(existing: string): string {
  const doc: unknown = existing.trim() ? JSON.parse(existing) : {};
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Error("daemon.json is not a JSON object");
  const cfg: Record<string, unknown> = { ...doc };
  if (!("live-restore" in cfg)) cfg["live-restore"] = true;
  if (!("builder" in cfg)) cfg.builder = { gc: { enabled: true, defaultKeepStorage: "5GB" } };
  const text = `${JSON.stringify(cfg, null, 2)}\n`;
  return text === existing ? existing : text;
}

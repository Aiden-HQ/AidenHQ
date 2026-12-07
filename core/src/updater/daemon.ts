// Docker's daemon.json as the updater writes it (phase 7 owns it; legacy ops/vm/setup.sh's `daemon_merge` stays as it is). The merge
// is key by key and idempotent. The runsc runtime runs with `--overlay2=none`: its default overlay grows runtime memory from 61 MB to
// 1.2 GB on a 200k-file write (phase 6 spike S1), and the flag applies to every runsc container on the host.
import { existsSync, statfsSync } from "node:fs";
import { dirname } from "node:path";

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

const BUILD_CACHE_FLOOR_GB = 20;
const BUILD_CACHE_TOP_GB = 45;
/** The build-cache ceiling (legacy's `ops/prune-docker.sh`): 15 % of the disk Docker's data root lives on, 20 to 45 GB. A fixed 20 GB
 * evicted the shared base layers on a roomy disk, so every deploy rebuilt every image; the floor stays. A disk that could not be
 * read (`undefined`) gives the floor. Docker's GB are 10^9 bytes. */
export function buildCacheCeilingGb(diskBytes: number | undefined): number {
  const gb = diskBytes === undefined || !Number.isFinite(diskBytes) || diskBytes <= 0 ? 0 : Math.floor((diskBytes * 15) / 100 / 1e9);
  return Math.min(BUILD_CACHE_TOP_GB, Math.max(BUILD_CACHE_FLOOR_GB, gb));
}

/** Where Docker keeps its data: the file's `data-root` when an operator moved it, else /var/lib/docker. */
export function dataRootOf(existing: string): string {
  try {
    const doc: unknown = existing.trim() ? JSON.parse(existing) : {};
    if (typeof doc === "object" && doc !== null && "data-root" in doc && typeof doc["data-root"] === "string" && doc["data-root"]) return doc["data-root"];
  } catch {
    // ignore: an unreadable daemon.json is mergeCaps's to refuse; the default root is only a guess for the size
  }
  return "/var/lib/docker";
}

/** The size of the disk holding `path`, or of its nearest existing parent (Docker's data root before Docker ran), or undefined. */
export function diskBytesAt(path: string): number | undefined {
  try {
    let at = path;
    while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
    const f = statfsSync(at);
    return f.blocks * f.bsize;
  } catch {
    return undefined;
  }
}

/** The host-wide Docker caps an install sets only where `daemon.json` has none: live-restore (containers survive a daemon restart)
 * and a build-cache cap (`ceilingGb`, see buildCacheCeilingGb). An operator's own value is never replaced (replaceOldCap). */
export function mergeCaps(existing: string, ceilingGb: number): string {
  return replaceOldCap(mergeCapsFresh(existing, ceilingGb), ceilingGb);
}

/** The one value an earlier release of this installer wrote itself (a 5 GB cap, which evicted shared base layers) becomes the ceiling; any
 * other `builder` value is an operator's and stays. The text comes back unchanged when there is nothing to replace. */
export function replaceOldCap(existing: string, ceilingGb: number): string {
  const doc: unknown = existing.trim() ? JSON.parse(existing) : {};
  if (typeof doc !== "object" || doc === null || Array.isArray(doc) || !("builder" in doc) || JSON.stringify(doc.builder) !== JSON.stringify(OLD_BUILDER)) return existing;
  return `${JSON.stringify({ ...doc, builder: { gc: { enabled: true, defaultKeepStorage: `${ceilingGb}GB` } } }, null, 2)}\n`;
}

function mergeCapsFresh(existing: string, ceilingGb: number): string {
  const doc: unknown = existing.trim() ? JSON.parse(existing) : {};
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Error("daemon.json is not a JSON object");
  const cfg: Record<string, unknown> = { ...doc };
  if (!("live-restore" in cfg)) cfg["live-restore"] = true;
  if (!("builder" in cfg)) cfg.builder = { gc: { enabled: true, defaultKeepStorage: `${ceilingGb}GB` } };
  const text = `${JSON.stringify(cfg, null, 2)}\n`;
  return text === existing ? existing : text;
}
const OLD_BUILDER = { gc: { enabled: true, defaultKeepStorage: "5GB" } };

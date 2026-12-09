// Fakes for the updater tests: release manifests, a GitHub that serves one release, a recording Host and an in-memory Fs.
import { createHash } from "node:crypto";
import type { CoreManifest, Fs, Host, ReleaseRun, ReleaseSource, UpdaterState } from "../../src/updater/index.ts";

export const h = (c: string, n = 64) => c.repeat(n);
export const RUNNING_KERNEL = h("1", 40);
export const KERNEL = h("2", 40);
export const TAG_COMMIT = h("3", 40);
export const RUN_URL = "https://github.com/Aiden-HQ/aidenhq-distro/actions/runs/42";

export function manifest(o: Partial<CoreManifest> = {}): CoreManifest {
  return {
    release: "core-2026.12.20", format: 1, kernel: KERNEL, schema: 17, min_from: null, upgrade: "auto", notes: ["New: a thing"], foreign: {},
    images: {
      aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("a")}`, postgres: `docker.io/pgvector/pgvector@sha256:${h("b")}`,
      caddy: `docker.io/library/caddy@sha256:${h("c")}`, cloudflared: `docker.io/cloudflare/cloudflared@sha256:${h("f")}`,
    },
    updater: { "linux-amd64": `sha256:${h("d")}`, "linux-arm64": `sha256:${h("e")}` },
    ...o,
  };
}

export type GitHubWorld = {
  file: Record<string, unknown>; asset: Record<string, unknown>; tagOnMain: boolean; kernelOnMain: boolean; ciGreen: boolean;
  descends: boolean; prerelease: boolean; run: ReleaseRun;
};

/** One published release, `core-2026.12.20` unless the file says otherwise, every check passing until a test changes one. */
export function world(o: Partial<GitHubWorld> = {}): GitHubWorld {
  const { tested: _t, ...file } = manifest();
  return {
    file, asset: { ...file, tested: RUN_URL }, tagOnMain: true, kernelOnMain: true, ciGreen: true, descends: true, prerelease: false,
    run: { path: ".github/workflows/release-core.yml", head_sha: TAG_COMMIT, head_branch: "core-2026.12.20", event: "workflow_dispatch", status: "completed", conclusion: "success", jobs: { verify: "success", publish: "success", latest: "success" } },
    ...o,
  };
}

export function source(w: GitHubWorld, binaries: Record<string, Uint8Array> = {}): ReleaseSource {
  return {
    tagCommit: async (name) => (name === w.file.release ? TAG_COMMIT : null),
    onMain: async (repo, sha) => (repo === "distro" ? sha === TAG_COMMIT && w.tagOnMain : w.kernelOnMain),
    descends: async () => w.descends,
    fileAt: async (commit, path) => (commit === TAG_COMMIT && path === `core/releases/${String(w.file.release)}.json` ? JSON.stringify(w.file) : null),
    release: async () => ({ draft: false, prerelease: w.prerelease }),
    run: async () => w.run,
    ciGreen: async () => w.ciGreen,
    graduated: async () => (w.prerelease ? [] : [String(w.file.release)]),
    asset: async (release, file) => binaries[file] ?? new TextEncoder().encode(release === w.file.release && file === `${release}.json` ? JSON.stringify(w.asset) : "{}"),
  };
}

export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/** An in-memory Fs that logs every operation into `log` (shared with the Host's calls, to check their order). */
export function memFs(log: string[], files = new Map<string, string>()): Fs & { files: Map<string, string>; killOn?: ((path: string, text: string) => boolean) | undefined } {
  const fs: Fs & { files: Map<string, string>; killOn?: ((path: string, text: string) => boolean) | undefined } = {
    files,
    read: (p) => files.get(p) ?? null,
    write(p, text) {
      if (fs.killOn?.(p, text)) throw new Killed(p);
      log.push(`write ${p.split("/").pop()}${p.endsWith("state.json.tmp") ? ` ${JSON.parse(text).phase}` : ""}`);
      files.set(p, text);
    },
    rename(a, b) {
      log.push(`rename ${b.split("/").pop()}`);
      const t = files.get(a);
      if (t !== undefined) files.set(b, t);
      files.delete(a);
    },
    fsyncDir: (d) => void log.push(`fsyncDir ${d}`),
  };
  return fs;
}

/** The process died here: no step or store catches it. */
export class Killed extends Error {}

type FakeHost = Host & { calls: string[]; fail: Partial<Record<string, string>>; installed: number; digest: string; modules: boolean; route: { ok: true } | { ok: false; hop: string } };

/** A Host whose every method succeeds and logs its name (and the release for up/open), unless `fail[name]` holds a reason. */
export function fakeHost(log: string[], o: { installed?: number; digest?: string } = {}): FakeHost {
  const host: FakeHost = {
    calls: log, fail: {}, modules: false, installed: o.installed ?? 17, digest: o.digest ?? manifest().updater[process.arch === "arm64" ? "linux-arm64" : "linux-amd64"], route: { ok: true },
    pull: async () => rec("pull"),
    stop: async () => rec("stop"),
    dump: async () => rec("dump"),
    restoreDump: async () => rec("restoreDump"),
    migrate: async () => rec("migrate"),
    migrationEnded: async () => rec("migrationEnded"),
    installedSchema: async () => (rec("installedSchema"), host.installed),
    up: async (m) => rec("up", m.release),
    prepared: async () => rec("prepared"),
    open: async (r) => rec("open", r),
    ready: async () => rec("ready"),
    verifyRoute: async () => (rec("verifyRoute"), host.route),
    exposeLocal: async () => rec("exposeLocal"),
    disk: async () => (rec("disk"), { free: 500e9, total: 1000e9 }),
    dbBytes: async () => (rec("dbBytes"), 1e9),
    missingImageBytes: async () => (rec("missingImageBytes"), 2e9),
    prune: async () => rec("prune"),
    capBuildCache: async () => rec("capBuildCache"),
    moduleMigrationsChanged: async () => (rec("moduleMigrationsChanged"), host.modules),
    tidySecrets: async () => (rec("tidySecrets"), null),
    selfDigest: async () => (rec("selfDigest"), host.digest),
    selfReplace: async () => rec("selfReplace"),
  };
  function rec(name: string, arg?: string) {
    log.push(arg ? `${name} ${arg}` : name);
    const why = host.fail[name];
    if (why) throw new Error(why);
  }
  return host;
}

export const PREVIOUS = manifest({ release: "core-2026.12.13", kernel: RUNNING_KERNEL, schema: 17 });
export const TARGET = manifest({ release: "core-2026.12.20", schema: 19 });

type Extra = { settled?: boolean; last?: "rollback" | "restored" | "reverting" | "prepared" | "reopening" | "pulled" };
export function state(phase: UpdaterState["phase"], { settled = false, last = "prepared", ...o }: Partial<Omit<UpdaterState, "phase">> & Extra = {}): UpdaterState {
  const base = { to: TARGET, from: PREVIOUS, origin: "kernel" as const, manifestSha256: h("9"), attempt: "2026-12-06T00:00:00.000Z", force: false, nightly: true, dumpDue: true, dumped: false, replaced: false, why: null, at: "2026-12-06T00:00:00.000Z", ...o };
  if (phase === "good") return { ...base, phase, settled };
  if (phase === "failed" || phase === "failed_forward" || phase === "failed_hard") return { ...base, phase, why: base.why ?? "x", last };
  return { ...base, phase };
}

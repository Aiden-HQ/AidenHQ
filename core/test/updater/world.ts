// Fakes for the updater tests: release manifests, a distro that serves them, a recording Host and an in-memory Fs.
import { createHash } from "node:crypto";
import { Refused, fileStore, wire, type CoreManifest, type Host, type UpdaterState } from "../../src/updater/index.ts";

export type Fs = NonNullable<Parameters<typeof fileStore>[1]>;
export type ReleaseSource = NonNullable<NonNullable<Parameters<typeof wire>[0]>["source"]>;
type ServerSteps = NonNullable<Host["server"]>;
type Stopped = Exclude<Awaited<ReturnType<Host["stop"]>>, void>[number];

export const h = (c: string, n = 64) => c.repeat(n);
const RUNNING_KERNEL = h("1", 40);
export const KERNEL = h("2", 40);

export function manifest(o: Partial<CoreManifest> = {}): CoreManifest {
  return {
    release: "core-2026.12.20", format: 1, kernel: KERNEL, schema: 17, min_from: null, upgrade: "auto", notes: ["New: a thing"], foreign: {},
    images: {
      aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("a")}`, postgres: `docker.io/pgvector/pgvector@sha256:${h("b")}`,
      caddy: `docker.io/library/caddy@sha256:${h("c")}`,
    },
    updater: { "linux-amd64": `sha256:${h("d")}`, "linux-arm64": `sha256:${h("e")}` },
    ...o,
  };
}

/** The distro as the updater reads it: the stable channel file, the manifests on main and the release assets. */
/** `unpublished`: cut (the manifest is on main) but never published, so the release has no assets. */
export type Distro = { channel?: unknown; manifests?: Record<string, unknown>; unpublished?: string[]; binaries?: Record<string, Uint8Array> };

export function source(d: Distro = {}): ReleaseSource {
  const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
  return {
    channel: async () => (d.channel === undefined ? null : bytes(d.channel)),
    manifest: async (name) => (d.manifests?.[name] === undefined ? null : bytes(d.manifests[name])),
    asset: async (release, file) => {
      if (d.binaries?.[file]) return d.binaries[file];
      if (file === `${release}.json` && (d.manifests?.[release] === undefined || d.unpublished?.includes(release))) throw new Refused(`release not published yet: ${release}`);
      return file === `${release}.json` ? bytes(d.manifests?.[release]) : new Uint8Array();
    },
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

/** `dbDown`: how many more `dbReady` asks Postgres refuses; `appsFailed`: what `resumeApps` reports did not start. */
/** `busyReads`: what each `busy` read answers, in turn (the last one repeats; empty: 0). */
type FakeHost = Host & ServerSteps & { server: ServerSteps; calls: string[]; fail: Partial<Record<string, string>>; installed: number; digest: string; binary: string; modules: boolean; route: { ok: true } | { ok: false; hop: string }; dbDown: number; appsFailed: string[]; busyReads: (number | undefined)[]; stops?: Stopped[] };

/** A Host whose every method succeeds and logs its name (and the release for up/open), unless `fail[name]` holds a reason. */
export function fakeHost(log: string[], o: { installed?: number; digest?: string; installedDigest?: string } = {}): FakeHost {
  const host: Omit<FakeHost, "server"> = {
    calls: log, fail: {}, modules: false, dbDown: 0, appsFailed: [], busyReads: [], installed: o.installed ?? 17, digest: o.digest ?? manifest().updater[process.arch === "arm64" ? "linux-arm64" : "linux-amd64"], binary: o.installedDigest ?? o.digest ?? manifest().updater[process.arch === "arm64" ? "linux-arm64" : "linux-amd64"], route: { ok: true },
    pull: async () => rec("pull"),
    drain: async () => rec("drain"),
    busy: async () => (rec("busy"), host.busyReads.length > 1 ? host.busyReads.shift() : host.busyReads.length ? host.busyReads[0] : 0),
    stop: async () => (rec("stop"), host.stops),
    dump: async () => rec("dump"),
    restoreDump: async () => rec("restoreDump"),
    pruneDumps: async (keep) => void rec(`pruneDumps ${keep}`),
    migrate: async () => rec("migrate"),
    migrationEnded: async () => rec("migrationEnded"),
    installedSchema: async () => (rec("installedSchema"), host.installed),
    up: async (m) => rec("up", m.release),
    prepared: async () => rec("prepared"),
    open: async (r) => rec("open", r),
    ready: async () => rec("ready"),
    verifyRoute: async () => (rec("verifyRoute"), host.route),
    quiesce: async (o) => (rec(o?.all ? "quiesce all" : "quiesce"), host.stops),
    resumeApps: async () => (rec("resumeApps"), host.appsFailed),
    // Not recorded unless it says no: every database step asks, and the order of the steps is what the tests read.
    dbReady: async () => (host.dbDown > 0 ? (host.dbDown--, rec("dbDown"), false) : true),
    restoreEnded: async () => rec("restoreEnded"),
    heldChecks: async (r) => rec("heldChecks", r),
    disk: async () => (rec("disk"), { free: 500e9, total: 1000e9 }),
    directPortConflict: async () => undefined,
    dbBytes: async () => (rec("dbBytes"), 1e9),
    missingImageBytes: async () => (rec("missingImageBytes"), 2e9),
    images: async (m) => Object.values(m.images),
    prune: async () => rec("prune"),
    moduleMigrationsChanged: async () => (rec("moduleMigrationsChanged"), host.modules),
    selfDigest: async () => (rec("selfDigest"), host.digest),
    installedDigest: async () => (rec("installedDigest"), host.binary),
    packages: async () => rec("packages"),
    selfReplace: async () => rec("selfReplace"),
  };
  function rec(name: string, arg?: string) {
    log.push(arg ? `${name} ${arg}` : name);
    const why = host.fail[name];
    if (why) throw new Error(why);
  }
  return Object.assign(host, { server: host });
}

export const PREVIOUS = manifest({ release: "core-2026.12.13", kernel: RUNNING_KERNEL, schema: 17 });
export const TARGET = manifest({ release: "core-2026.12.20", schema: 19 });

type Extra = { settled?: boolean; last?: "rollback" | "restored" | "reverting" | "prepared" | "reopening" | "pulled" };
export function state(phase: UpdaterState["phase"], { settled = false, last = "prepared", ...o }: Partial<Omit<UpdaterState, "phase">> & Extra = {}): UpdaterState {
  const base = { to: TARGET, from: PREVIOUS, origin: "kernel" as const, manifestSha256: h("9"), attempt: "2026-12-06T00:00:00.000Z", force: false, nightly: true, dumpDue: true, coreDue: true, dumped: false, replaced: false, why: null, at: "2026-12-06T00:00:00.000Z", phases: {}, ...o };
  if (phase === "good") return { ...base, phase, settled };
  if (phase === "failed" || phase === "failed_forward" || phase === "failed_hard") return { ...base, phase, why: base.why ?? "x", last };
  return { ...base, phase };
}

// The launcher's one seam to what runs its boxes: Docker on a server (docker.ts `dockerRuntime`), Kubernetes pods on a hosted
// install. A launch is described once, as structured inputs (kinds.ts `launchInputs`), and each runtime turns them into its own
// objects: a `docker run` line, or a pod.
import { createHash } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { AppBuildOptions, AppBuildView, AppHealthcheck, AppRun, AppSpec, AppStats, AppStatus, Limits, RunnerSpec } from "./protocol.ts";

export type { AppStats } from "./protocol.ts";

export type Box = {
  name: string;
  // The runtime's own id: a name a later box may take again, this never.
  cid: string;
  id: string;
  gen: number;
  kind: string;
  deadline: number | null;
  config: string | null;
  image: string | null;
  // An app's other service (its compose name); null for every other box, an app's main one included.
  service: string | null;
  state: "running" | "created" | "exited";
  exitCode: number | null;
  oom: boolean;
  // The memory cap the runtime enforces on the box (MiB); null when it declares none.
  memoryMb: number | null;
  restarts: number;
  startedAt: string | null;
  finishedAt: string | null;
};

// `source` is a path on the launcher's own disk (its state folder); a named volume is the runtime's own storage.
export type Bind = { source: string; target: string; readOnly: boolean };
export type NamedVolume = { name: string; target: string; readOnly: boolean };

/** One box, as every runtime starts it. `envFile` is the run-scoped credential file (0600, removed once started). */
export type LaunchInputs = {
  name: string;
  image: string;
  env: Record<string, string>;
  envFile?: string;
  binds: Bind[];
  volumes: NamedVolume[];
  tmpfs: string[];
  network: string;
  ip?: string;
  // `name:address` entries the box resolves without DNS.
  hosts: string[];
  labels: Record<string, string>;
  // null: the image's own user.
  user: string | null;
  readOnly: boolean;
  // `entrypoint` null keeps the image's; an empty one clears it. `command` follows it.
  command: string[];
  entrypoint: string[] | null;
  workdir?: string;
  resources: Limits & { shm: boolean };
  runtimeClass: string;
  securityOpts: string[];
  capDrop: string[];
  capAdd: string[];
  restart?: string;
  logDriver?: string;
  health?: AppHealthcheck;
};

/** A process run in a box: its streams and how it ended (null: killed or never started). */
export type ExecStream = { stdin: Writable; stdout: Readable; stderr: Readable; exit: Promise<number | null>; kill(): void };

/** A box as its runtime holds it: what `exec` names it by (never a later box's), its image as named and as resolved, and its mounts (a named volume by its name, a bind by its path). */
type BoxDetail = { id: string; image: string; imageId: string; mounts: { source: string; target: string }[] };

/** A box that ended, for the kernel's reconciler to look now. */
export type Ended = { name: string; id: string; gen: number; kind: string; exitCode: number | null };

export interface Runtime {
  // gVisor is `runsc`; an untrusted app runs only there.
  readonly runtimeClass: string;
  // false: the runtime has no Docker networks to clean up and no images to inventory.
  readonly networks?: false;
  start(i: LaunchInputs): Promise<void>;
  list(sandbox?: string): Promise<Box[]>;
  remove(name: string): Promise<void>;
  stop(name: string, graceMs: number): Promise<void>;
  exec(name: string, cmd: string[], o: { stdin?: boolean; tty?: boolean; env?: Record<string, string> }): Promise<ExecStream>;
  logs(name: string, o: { follow: boolean; since?: number; tail?: number }): AsyncIterable<string>;
  // Every running app's CPU and memory, its services together, by app name.
  stats(): Promise<Record<string, AppStats>>;
  resolveDigest(ref: string): Promise<string>;
  // `changed`: something may want a sweep (a server's launcher sweeps on it; a hosted one sweeps on a timer).
  ended(signal?: AbortSignal, changed?: () => void): AsyncIterable<Ended>;
  // undefined: the runtime has no answer for it (the box is gone).
  inspect(name: string): Promise<BoxDetail | undefined>;
  // What `inspect` names a box on this image by; undefined when the image is not here.
  imageId(ref: string): Promise<string | undefined>;
  volumes: Volumes;
  disk(): Promise<{ free: number; total: number }>;
  images(): Promise<string[]>;
  // The image is here to start from, pulled if missing (a runtime that pulls at start leaves this out).
  ensureImage?(ref: string, o: { timeoutMs: number }): Promise<void>;
  // A hosted runtime's own ways for what a server does with Docker itself (absent: the launcher's Docker code runs).
  apps?: Apps;
  appBuilds?: AppBuilder;
  runners?: Runners;
  // The `name:address` entries a page canary's browser resolves the gate by (a server makes it a network of its own).
  canaryHosts?(): Promise<string[]>;
}

/** Where a script reads its `input`. */
export const SCRIPT_INPUT = "/aidenhq-input";

/** A short `sh` script on one named volume, in a box of its own with no network and no other mount but `input` (a file on the launcher's disk, read-only). */
export type VolumeScript = { name: string; image: string; user: string; volume: string; target: string; script: string; args?: string[]; input?: string; timeoutMs: number; signal?: AbortSignal };

/** The runtime's named volumes (an agent's workspace, the shared package cache). */
export interface Volumes {
  exists(name: string): Promise<boolean>;
  // A running box mounts it.
  inUse(name: string): Promise<boolean>;
  // One already gone counts as removed; one a box still mounts is RuntimeFailed.
  remove(name: string): Promise<void>;
  // Runs to its end; the exit code is null when it was stopped, by `signal` or its time limit, and it is gone either way.
  run(s: VolumeScript): Promise<{ exitCode: number | null; output: string }>;
  // A script of this name runs, one an earlier launcher started included.
  running(name: string): Promise<boolean>;
}

/** Apps on a runtime: each generation its own workload (a hosted one) or containers (Docker) and address. Their boxes are in `list` (kind `app`). */
export interface Apps {
  // `i` is the main service's launch (kinds.ts launchInputs). Idempotent per generation; the serving one is stopped and kept.
  start(id: string, gen: number, spec: AppSpec, i: LaunchInputs): Promise<void>;
  status(b: Box): Promise<AppStatus>;
  // Where the generation answers (`name:port`) and where its health path is; undefined while it is not running.
  address(b: Box): Promise<{ address: string; health: string } | undefined>;
  restore(id: string, gen: number, from: number): Promise<void>;
  run(b: Box, script: string, timeoutMs: number): Promise<AppRun>;
  // An app's own data, gone with its last generation.
  purge(id: string): Promise<void>;
  // An app's logs: its main service's, one of its others by name, or every one's in turn (absent: the main box's own).
  logs?(b: Box, service: string | null, tail: number, since: number | undefined): Promise<string>;
}

/** App images built elsewhere (a build service), with the launcher's own context folder and the view the kernel reads. */
export interface AppBuilder {
  dir(id: string): string;
  context(id: string): string;
  status(app: string, id: string): Promise<AppBuildView>;
  start(app: string, id: string, o: AppBuildOptions): AppBuildView;
  prune(app: string, keep: string[]): Promise<string[]>;
  // While true a new build is refused (a hosted instance that is paused or upgrading).
  held?: (() => Promise<boolean>) | undefined;
}

/** CI runners: the release's runner image, its start file given to it alone. */
export interface Runners {
  // What a runner needs before it replaces another (Docker: its CI network and the image); a refusal leaves the earlier one running.
  prepare?(image: string): Promise<void>;
  start(id: string, gen: number, spec: RunnerSpec, image: string): Promise<void>;
  busy(name: string): Promise<boolean>;
}

/** A refusal the control API answers as is. */
export class Problem extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Where a hosted install's boxes run: the ComputeClass, the pod runtime class, the tolerations it needs and the person's node. */
export type Placement = {
  class: string;
  runtimeClass: string;
  tolerations: { key: string; operator: "Equal" | "Exists"; value?: string; effect?: string }[];
  node: string;
};

// A runtime's start or removal it refused, with the runtime's own words.
export class RuntimeFailed extends Error {}

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A box's name as a Kubernetes object name (an RFC 1123 label, at most 63 characters). A name that already is one stays as it
 * is; any other (an app service's `_`, upper case, too long) gets a hash of the original, so two names never meet. The
 * original is kept on the pod as an annotation.
 */
export function podName(name: string): string {
  if (DNS_LABEL.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 10);
  const stem = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 52).replace(/-+$/, "");
  return `${stem || "box"}-${hash}`;
}

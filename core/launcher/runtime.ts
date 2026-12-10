// The launcher's one seam to what runs its boxes: Docker on a server (docker.ts `dockerRuntime`), Kubernetes pods on a hosted
// install. A launch is described once, as structured inputs (kinds.ts `launchInputs`), and each runtime turns them into its own
// objects: a `docker run` line, or a pod.
import { createHash } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { AppHealthcheck, AppStats, Limits } from "./protocol.ts";

export type { AppStats } from "./protocol.ts";

export type Box = {
  name: string;
  // The runtime's own id: a name a later box may take again, this never.
  cid: string;
  id: string;
  gen: number;
  kind: string;
  deadline: number | null;
  tag: string | null;
  config: string | null;
  image: string | null;
  // An app's other service (its compose name); null for every other box, an app's main one included.
  service: string | null;
  state: "running" | "created" | "exited";
  exitCode: number | null;
  oom: boolean;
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

/** A box that ended, for the kernel's reconciler to look now. */
export type Ended = { name: string; id: string; gen: number; kind: string; exitCode: number | null };

export interface Runtime {
  // gVisor is `runsc`; an untrusted app runs only there.
  readonly runtimeClass: string;
  // false: the runtime has no Docker networks or volumes to clean up (a pod's storage is its run folder on the claim).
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
  ended(signal?: AbortSignal): AsyncIterable<Ended>;
  disk(): Promise<{ free: number; total: number }>;
  images(): Promise<string[]>;
  // The image is here to start from, pulled first when `pull` (a runtime that pulls at start leaves this out).
  ensureImage?(ref: string, o: { pull: boolean; timeoutMs: number }): Promise<void>;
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

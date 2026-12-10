// An in-memory Kubernetes API behind the host's KubeClient: objects by kind and name, resourceVersion checked on every replace,
// pods whose phase a test drives, Deployments that roll out unless a test holds them, and exec and log streams a test scripts.
import { Conflict, type ExecIo, type Kind, type KubeClient, type Obj } from "../../src/kube/index.ts";

type ExecReply = { out?: string; err?: string; code?: number; echo?: boolean };

export type FakeApi = KubeClient & {
  objects: Map<string, Obj>;
  /** Every write, in order: `create pods/x`, `replace deployments/kernel`, `delete secrets/y`. */
  writes: string[];
  /** A new pod's phase: Running unless the test says otherwise (Pending, Succeeded, Failed). */
  podPhase: (pod: Obj) => { phase: string; exitCode?: number; state?: Record<string, unknown> };
  /** A Deployment's rollout: ready unless this returns false (then it stays unavailable). */
  rollout: (d: Obj) => boolean;
  /** What an exec into a pod answers; `echo` sends stdin back on stdout. */
  onExec: (pod: string, cmd: string[]) => ExecReply;
  podLogs: Map<string, string>;
  setPod(name: string, phase: string, exitCode?: number): void;
  /** When set, a Deployment's replicas are pods (`<name>-0`, its template's labels), made and removed as it scales. */
  deploymentPods: boolean;
  /** The object as stored, read as plain JSON (a test reads any field), or throws. */
  must(kind: Kind, name: string): ReturnType<typeof JSON.parse>;
};

const key = (kind: Kind, name: string) => `${kind}/${name}`;
const clone = <T>(x: T): T => structuredClone(x);

export function fakeApi(namespace = "aidenhq-test"): FakeApi {
  const objects = new Map<string, Obj>();
  let rv = 0;
  const writes: string[] = [];
  const status = (kind: Kind, o: Obj): Obj => {
    if (kind === "pods") {
      const p = api.podPhase(o);
      const state = p.state ?? (p.exitCode !== undefined ? { terminated: { exitCode: p.exitCode } } : undefined);
      return { ...o, status: { phase: p.phase, ...(state ? { containerStatuses: [{ name: "box", state }] } : {}) } };
    }
    if (kind === "deployments") {
      const replicas = o.spec?.replicas ?? 1;
      const ok = api.rollout(o);
      return { ...o, metadata: { ...o.metadata }, status: { observedGeneration: 1, replicas, readyReplicas: ok ? replicas : 0, updatedReplicas: ok ? replicas : 0, availableReplicas: ok ? replicas : 0 } };
    }
    return o;
  };
  // A Deployment's pod, as the controller would keep it.
  const podsOf = (d: Obj) => {
    if (!api.deploymentPods) return;
    const pod = `${d.metadata.name}-0`;
    if ((d.spec?.replicas ?? 1) < 1) return void objects.delete(key("pods", pod));
    const t = d.spec?.template ?? {};
    const live = objects.get(key("pods", pod));
    if (live && JSON.stringify(live.spec) === JSON.stringify(t.spec)) return;
    objects.set(key("pods", pod), status("pods", { apiVersion: "v1", kind: "Pod", metadata: { name: pod, namespace, labels: { ...t.metadata?.labels }, annotations: { ...t.metadata?.annotations }, resourceVersion: String(++rv), creationTimestamp: new Date().toISOString() }, spec: clone(t.spec ?? {}) }));
  };
  const matches = (o: Obj, s?: Record<string, string>) => !s || Object.entries(s).every(([k, v]) => o.metadata.labels?.[k] === v);
  const api: FakeApi = {
    namespace,
    objects,
    writes,
    podPhase: () => ({ phase: "Running" }),
    rollout: () => true,
    onExec: () => ({ code: 0 }),
    podLogs: new Map(),
    deploymentPods: false,
    async get(kind, name) {
      const o = objects.get(key(kind, name));
      return o ? clone(o) : null;
    },
    async list(kind, s) {
      return [...objects.entries()].filter(([k, o]) => k.startsWith(`${kind}/`) && matches(o, s)).map(([, o]) => clone(o));
    },
    async create(kind, o) {
      if (objects.has(key(kind, o.metadata.name))) throw new Conflict(`${kind}/${o.metadata.name} exists`);
      writes.push(`create ${kind}/${o.metadata.name}`);
      const stored = status(kind, { ...clone(o), metadata: { ...clone(o.metadata), namespace, resourceVersion: String(++rv), creationTimestamp: new Date().toISOString() } });
      objects.set(key(kind, o.metadata.name), stored);
      if (kind === "deployments") podsOf(stored);
      return clone(stored);
    },
    async replace(kind, o) {
      const live = objects.get(key(kind, o.metadata.name));
      if (!live) throw new Error(`${kind}/${o.metadata.name} not found`);
      if (o.metadata.resourceVersion !== undefined && o.metadata.resourceVersion !== live.metadata.resourceVersion) throw new Conflict(`${kind}/${o.metadata.name} changed`);
      writes.push(`replace ${kind}/${o.metadata.name}`);
      const stored = status(kind, { ...clone(o), metadata: { ...clone(o.metadata), namespace, resourceVersion: String(++rv), ...(live.metadata.creationTimestamp ? { creationTimestamp: live.metadata.creationTimestamp } : {}) } });
      objects.set(key(kind, o.metadata.name), stored);
      if (kind === "deployments") podsOf(stored);
      return clone(stored);
    },
    async delete(kind, name) {
      if (kind === "deployments" && api.deploymentPods) objects.delete(key("pods", `${name}-0`));
      if (!objects.delete(key(kind, name))) return;
      writes.push(`delete ${kind}/${name}`);
    },
    async *logs(pod) {
      yield api.podLogs.get(pod) ?? "";
    },
    async exec(pod, cmd, o = {}): Promise<ExecIo> {
      if (!objects.has(key("pods", pod))) throw new Error(`pod ${pod} not found`);
      const r = api.onExec(pod, cmd);
      let out!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (out = c) });
      const stderr = new ReadableStream<Uint8Array>({ start: (c) => (r.err ? c.enqueue(new TextEncoder().encode(r.err)) : undefined, c.close()) });
      let done!: (n: number | null) => void;
      const exit = new Promise<number | null>((res) => (done = res));
      if (r.out) out.enqueue(new TextEncoder().encode(r.out));
      const finish = () => (out.close(), done(r.code ?? 0));
      const stdin = o.stdin
        ? new WritableStream<Uint8Array>({ write: (chunk) => void (r.echo ? out.enqueue(chunk) : undefined), close: finish })
        : null;
      if (!o.stdin) finish();
      return { stdin, stdout, stderr, exit, close: finish };
    },
    setPod(name, phase, exitCode) {
      const o = objects.get(key("pods", name));
      if (!o) throw new Error(`pod ${name} not found`);
      objects.set(key("pods", name), { ...o, metadata: { ...o.metadata, resourceVersion: String(++rv) }, status: { phase, ...(exitCode !== undefined ? { containerStatuses: [{ name: "box", state: { terminated: { exitCode } } }] } : {}) } });
    },
    must(kind, name) {
      const o = objects.get(key(kind, name));
      if (!o) throw new Error(`${kind}/${name} not found`);
      return JSON.parse(JSON.stringify(o));
    },
  };
  return api;
}

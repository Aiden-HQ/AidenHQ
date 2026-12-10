// A namespace-scoped Kubernetes client: the handful of kinds the host writes, nothing cluster-wide. The real one speaks the API
// server's REST with the pod's projected token; tests use test/kube/fake-api.ts behind the same interface.
import { readFileSync } from "node:fs";
import WebSocket from "ws";
import { z } from "zod";

const ExecStatus = z.object({ status: z.string().optional(), details: z.object({ causes: z.array(z.object({ reason: z.string().optional(), message: z.string().optional() })).optional() }).optional() });

export type Kind = "pods" | "configmaps" | "secrets" | "deployments" | "services" | "httproutes" | "persistentvolumeclaims";

export type Meta = { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; resourceVersion?: string; generation?: number; deletionTimestamp?: string; creationTimestamp?: string; uid?: string };
type Terminated = { exitCode?: number; reason?: string; startedAt?: string; finishedAt?: string };
/** What the host reads of a pod's or a Deployment's status. */
export type Status = {
  phase?: string;
  containerStatuses?: { name?: string; restartCount?: number; state?: { waiting?: { reason?: string }; running?: { startedAt?: string }; terminated?: Terminated } }[];
  observedGeneration?: number;
  replicas?: number;
  readyReplicas?: number;
  updatedReplicas?: number;
  availableReplicas?: number;
};
/** What the host reads of a spec (a Deployment's replicas and template, a Service's cluster IP); the rest is written whole. */
export type Spec = { replicas?: number; clusterIP?: string; template?: { metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> }; spec?: Record<string, unknown> }; [field: string]: unknown };
/** An object: its metadata, spec and status as far as the host reads them. */
export type Obj = { apiVersion: string; kind: string; metadata: Meta; spec?: Spec; status?: Status; data?: Record<string, string>; stringData?: Record<string, string>; type?: string };

/** A write that lost to another (a stale resourceVersion, or a create of a name that exists). */
export class Conflict extends Error {}

export type ExecIo = { stdin: WritableStream<Uint8Array> | null; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exit: Promise<number | null>; close(): void };

export interface KubeClient {
  readonly namespace: string;
  get(kind: Kind, name: string): Promise<Obj | null>;
  list(kind: Kind, selector?: Record<string, string>): Promise<Obj[]>;
  /** Throws Conflict when the name exists. */
  create(kind: Kind, o: Obj): Promise<Obj>;
  /** Replaces the object; with `metadata.resourceVersion` set, throws Conflict when another write came first. */
  replace(kind: Kind, o: Obj): Promise<Obj>;
  /** Gone already is fine. `graceSeconds`: the pod's grace period. */
  delete(kind: Kind, name: string, o?: { graceSeconds?: number }): Promise<void>;
  logs(pod: string, o?: { follow?: boolean; sinceSeconds?: number; tailLines?: number; container?: string }): AsyncIterable<string>;
  exec(pod: string, cmd: string[], o?: { stdin?: boolean; tty?: boolean; container?: string }): Promise<ExecIo>;
}

/** Create or replace, keeping the live object's resourceVersion: what the host writes is its own, so its last write wins. */
export async function apply(k: KubeClient, kind: Kind, o: Obj): Promise<Obj> {
  for (let i = 0; ; i++) {
    const live = await k.get(kind, o.metadata.name);
    try {
      if (!live) return await k.create(kind, o);
      // A Service keeps its cluster IP; a replace without it is refused.
      const spec = kind === "services" && live.spec?.clusterIP ? { ...o.spec, clusterIP: live.spec.clusterIP } : o.spec;
      return await k.replace(kind, { ...o, ...(spec ? { spec } : {}), metadata: { ...o.metadata, ...(live.metadata.resourceVersion ? { resourceVersion: live.metadata.resourceVersion } : {}) } });
    } catch (e) {
      if (!(e instanceof Conflict) || i >= 4) throw e;
    }
  }
}

const API: Record<Kind, string> = {
  pods: "api/v1",
  configmaps: "api/v1",
  secrets: "api/v1",
  services: "api/v1",
  persistentvolumeclaims: "api/v1",
  deployments: "apis/apps/v1",
  httproutes: "apis/gateway.networking.k8s.io/v1",
};

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";

/** The in-cluster client: the API server from the pod's environment, the projected token read fresh on every call (it rotates). */
export function inCluster(o: { namespace?: string; tokenFile?: string; caFile?: string; server?: string } = {}): KubeClient {
  const namespace = o.namespace ?? readFileSync(`${SA}/namespace`, "utf8").trim();
  const server = o.server ?? `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? "443"}`;
  const ca = readFileSync(o.caFile ?? `${SA}/ca.crt`, "utf8");
  const token = () => readFileSync(o.tokenFile ?? `${SA}/token`, "utf8").trim();
  const url = (kind: Kind, name?: string, q?: URLSearchParams) => `${server}/${API[kind]}/namespaces/${namespace}/${kind}${name ? `/${encodeURIComponent(name)}` : ""}${q && [...q].length ? `?${q}` : ""}`;
  const call = async (method: string, u: string, body?: unknown): Promise<Response> =>
    // as: Bun's fetch takes `tls` beside the standard init
    fetch(u, { method, headers: { authorization: `Bearer ${token()}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), tls: { ca } } as RequestInit);
  const json = async (r: Response, what: string): Promise<Obj> => {
    if (r.status === 409) throw new Conflict(`${what}: ${(await r.text()).slice(0, 300)}`);
    if (!r.ok) throw new Error(`${what} failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
    // as: the API server's own answer for the kind asked for
    return (await r.json()) as Obj;
  };
  const selector = (s?: Record<string, string>) => new URLSearchParams(s ? { labelSelector: Object.entries(s).map(([k, v]) => `${k}=${v}`).join(",") } : {});
  return {
    namespace,
    async get(kind, name) {
      const r = await call("GET", url(kind, name));
      if (r.status === 404) return null;
      return json(r, `reading ${kind}/${name}`);
    },
    async list(kind, s) {
      const r = await call("GET", url(kind, undefined, selector(s)));
      if (r.status === 409) throw new Conflict(`listing ${kind}`);
      const body: unknown = await r.json();
      if (!r.ok) throw new Error(`listing ${kind} failed (${r.status})`);
      // as: the API server's list of the kind asked for
      return (body as { items: Obj[] }).items;
    },
    create: async (kind, obj) => json(await call("POST", url(kind), obj), `creating ${kind}/${obj.metadata.name}`),
    replace: async (kind, obj) => json(await call("PUT", url(kind, obj.metadata.name), obj), `replacing ${kind}/${obj.metadata.name}`),
    async delete(kind, name, d = {}) {
      const r = await call("DELETE", url(kind, name), { kind: "DeleteOptions", apiVersion: "v1", propagationPolicy: "Background", ...(d.graceSeconds !== undefined ? { gracePeriodSeconds: d.graceSeconds } : {}) });
      if (r.status !== 404 && !r.ok) throw new Error(`deleting ${kind}/${name} failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
    },
    async *logs(pod, l = {}) {
      const q = new URLSearchParams({ ...(l.follow ? { follow: "true" } : {}), ...(l.sinceSeconds !== undefined ? { sinceSeconds: String(l.sinceSeconds) } : {}), ...(l.tailLines !== undefined ? { tailLines: String(l.tailLines) } : {}), ...(l.container ? { container: l.container } : {}) });
      const r = await call("GET", `${url("pods", pod)}/log${[...q].length ? `?${q}` : ""}`);
      if (!r.ok || !r.body) throw new Error(`reading the logs of ${pod} failed (${r.status})`);
      const decoder = new TextDecoder();
      for await (const chunk of r.body) yield decoder.decode(chunk, { stream: true });
    },
    exec: (pod, cmd, e = {}) => execOver(`${url("pods", pod).replace(/^http/, "ws")}/exec?${new URLSearchParams([...cmd.map((c): [string, string] => ["command", c]), ["stdout", "true"], ["stderr", "true"], ["stdin", String(Boolean(e.stdin))], ["tty", String(Boolean(e.tty))], ...(e.container ? [["container", e.container] satisfies [string, string]] : [])])}`, token(), ca, Boolean(e.stdin)),
  };
}

/** The exec subprotocol (v5.channel.k8s.io): the first byte of each frame is the stream (0 stdin, 1 stdout, 2 stderr, 3 status, 255 close). */
function execOver(u: string, token: string, ca: string, withStdin: boolean): Promise<ExecIo> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(u, ["v5.channel.k8s.io"], { headers: { authorization: `Bearer ${token}` }, ca });
    let out!: ReadableStreamDefaultController<Uint8Array>;
    let err!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (out = c) });
    const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (err = c) });
    let done!: (code: number | null) => void;
    const exit = new Promise<number | null>((r) => (done = r));
    // Unknown until the status channel says: a socket that drops first is not a success.
    let code: number | null = null;
    ws.on("message", (data: Buffer) => {
      const ch = data[0];
      const body = new Uint8Array(data.subarray(1));
      if (ch === 1) out.enqueue(body);
      else if (ch === 2) err.enqueue(body);
      else if (ch === 3) {
        // The status channel: Success, or a Failure whose cause names the exit code.
        const s = ExecStatus.parse(JSON.parse(new TextDecoder().decode(body)));
        code = s.status === "Success" ? 0 : Number(s.details?.causes?.find((c) => c.reason === "ExitCode")?.message ?? 1);
      }
    });
    ws.on("close", () => {
      out.close();
      err.close();
      done(code);
    });
    ws.on("error", reject);
    ws.on("open", () => {
      const stdin = withStdin
        ? new WritableStream<Uint8Array>({
            write: (chunk) => void ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(chunk)])),
            close: () => void ws.send(Buffer.from([255, 0])),
          })
        : null;
      resolve({ stdin, stdout, stderr, exit, close: () => ws.close() });
    });
  });
}

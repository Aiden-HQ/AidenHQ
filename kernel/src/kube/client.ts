// The Kubernetes API as the kernel's ServiceAccount (hosted: AIDENHQ_RUNTIME=kubernetes), over node:https with no client
// library. The token is re-read on every call (the kubelet rotates the projected file). AIDENHQ_KUBE_API points it at
// another server (a `kubectl proxy` for a local check: plain http, no token).
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

export type KubeObject = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string>; [k: string]: unknown }; [k: string]: unknown };
export type Kube = {
  request<T = any>(method: string, path: string, body?: unknown, contentType?: string): Promise<{ status: number; json: T }>;
  /** A streaming GET (a pod's log with follow=true): the body as it comes; a non-2xx throws with its status. */
  stream(path: string): Promise<Readable>;
  /** Server-side apply, field manager `aidenhq`, forced: this object as the kernel wants it. */
  apply(obj: KubeObject): Promise<KubeObject>;
  /** A delete that is a no-op when the object is gone; `uid` makes it touch only that object (a precondition). */
  remove(path: string, o?: { uid?: string }): Promise<void>;
  /** A command in a pod's container (the exec subresource over a WebSocket, channel protocol v5): `stdin` is piped in and closed
   * at its end, the output goes to `out`/`err` as it comes, and the command's exit code is the answer. Node's WebSocket trusts
   * the cluster CA only through NODE_EXTRA_CA_CERTS (kube/exec.ts sets it for its own process). */
  exec(ns: string, pod: string, container: string, argv: string[], o?: { stdin?: Readable; out?: (b: Buffer) => void; err?: (b: Buffer) => void; timeoutMs?: number }): Promise<number>;
};

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
export const inCluster = () => Boolean(process.env.KUBERNETES_SERVICE_HOST);

export function kubeClient({ base = process.env.AIDENHQ_KUBE_API || `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT || 443}`, tokenFile = `${SA}/token`, caFile = `${SA}/ca.crt` }: { base?: string; tokenFile?: string; caFile?: string } = {}): Kube {
  const url = new URL(base);
  const tls = url.protocol === "https:";
  const ca = tls ? (() => { try { return readFileSync(caFile); } catch { return undefined; } })() : undefined;
  const token = () => { if (!tls) return undefined; try { return readFileSync(tokenFile, "utf8").trim(); } catch { return undefined; } };
  function call(method: string, path: string, body: unknown, contentType: string, timeoutMs: number): Promise<http.IncomingMessage> {
    const data = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const t = token();
    const opts = { method, host: url.hostname, port: url.port || (tls ? 443 : 80), path, timeout: timeoutMs, headers: { accept: "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}), ...(data ? { "content-type": contentType, "content-length": data.length } : {}) }, ...(tls ? { ca } : {}) };
    return new Promise((resolve, reject) => {
      const req = (tls ? https : http).request(opts, resolve);
      req.on("timeout", () => req.destroy(new Error(`the Kubernetes API didn't answer ${method} ${path}`)));
      req.on("error", reject);
      req.end(data);
    });
  }
  async function request<T>(method: string, path: string, body?: unknown, contentType = "application/json") {
    const res = await call(method, path, body, contentType, 60_000);
    let text = "";
    for await (const c of res) text += c;
    let json: any = undefined;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = { message: text.slice(0, 300) }; }
    return { status: res.statusCode ?? 0, json: json as T };
  }
  const fail = (what: string, r: { status: number; json: any }) => Object.assign(new Error(`${what}: ${r.status} ${String(r.json?.message ?? "").slice(0, 300)}`), { status: r.status });
  return {
    request,
    async stream(path) {
      const res = await call("GET", path, undefined, "", 0);
      if ((res.statusCode ?? 0) >= 300) {
        let text = "";
        for await (const c of res) text += c;
        throw fail(`GET ${path}`, { status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() });
      }
      return res;
    },
    async apply(obj) {
      const r = await request<KubeObject>("PATCH", `${objectPath(obj)}?fieldManager=aidenhq&force=true`, obj, "application/apply-patch+yaml");
      if (r.status >= 300) throw fail(`apply ${obj.kind} ${obj.metadata.name}`, r);
      return r.json;
    },
    async remove(path, o = {}) {
      const r = await request("DELETE", path, { kind: "DeleteOptions", apiVersion: "v1", propagationPolicy: "Background", ...(o.uid ? { preconditions: { uid: o.uid } } : {}) });
      // 404: already gone; 409: the precondition failed, so the name is another object's now, which is never ours to delete.
      if (r.status >= 300 && r.status !== 404 && r.status !== 409) throw fail(`DELETE ${path}`, r);
    },
    exec(ns, pod, container, argv, o = {}) {
      const q = new URLSearchParams([["container", container], ...argv.map((a) => ["command", a]), ["stdout", "1"], ["stderr", "1"], ...(o.stdin ? [["stdin", "1"]] : [])]);
      const t = token();
      const ws = new WebSocket(`${tls ? "wss" : "ws"}://${url.host}/api/v1/namespaces/${ns}/pods/${pod}/exec?${q}`, ["v5.channel.k8s.io", ...(t ? [`base64url.bearer.authorization.k8s.io.${Buffer.from(t).toString("base64url")}`] : [])]);
      ws.binaryType = "arraybuffer";
      return new Promise<number>((ok, no) => {
        let code: number | undefined;
        const timer = o.timeoutMs ? setTimeout(() => (no(new Error(`exec in ${pod} timed out`)), ws.close()), o.timeoutMs) : undefined;
        ws.onopen = () => {
          o.stdin?.on("data", (d: Buffer) => ws.send(Buffer.concat([Buffer.from([0]), d])));
          o.stdin?.on("end", () => ws.send(Buffer.from([255, 0]))); // v5: close the stdin channel
        };
        ws.onmessage = (m) => {
          const b = Buffer.from(m.data as ArrayBuffer);
          if (b[0] === 1) o.out?.(b.subarray(1));
          else if (b[0] === 2) o.err?.(b.subarray(1));
          else if (b[0] === 3) {
            const st = JSON.parse(b.subarray(1).toString() || "{}");
            const exit = st.details?.causes?.find((c: { reason?: string }) => c.reason === "ExitCode")?.message;
            code = st.status === "Success" ? 0 : Number(exit) || 1;
            if (exit === undefined && st.status !== "Success") o.err?.(Buffer.from(`${st.message ?? "exec failed"}\n`));
          }
        };
        ws.onerror = () => { clearTimeout(timer); no(new Error(`exec in ${pod}: the connection to the Kubernetes API failed`)); };
        ws.onclose = () => { clearTimeout(timer); code === undefined ? no(new Error(`exec in ${pod}: the connection closed before the command ended`)) : ok(code); };
      });
    },
  };
}

const PLURAL: Record<string, string> = { Deployment: "deployments", StatefulSet: "statefulsets", Service: "services", PersistentVolumeClaim: "persistentvolumeclaims", ConfigMap: "configmaps", Secret: "secrets", NetworkPolicy: "networkpolicies", CiliumNetworkPolicy: "ciliumnetworkpolicies", Job: "jobs", CronJob: "cronjobs", ServiceAccount: "serviceaccounts" };
/** The REST path of a namespaced object (or its collection, without a name). */
export function objectPath(o: { apiVersion: string; kind: string; metadata: { name?: string; namespace?: string } }, named = true) {
  const plural = PLURAL[o.kind];
  if (!plural) throw new Error(`no REST path for kind ${o.kind}`);
  const group = o.apiVersion.includes("/") ? `/apis/${o.apiVersion}` : `/api/${o.apiVersion}`;
  return `${group}/namespaces/${o.metadata.namespace}/${plural}${named ? `/${o.metadata.name}` : ""}`;
}

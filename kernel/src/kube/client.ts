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
  };
}

const PLURAL: Record<string, string> = { Deployment: "deployments", StatefulSet: "statefulsets", Service: "services", PersistentVolumeClaim: "persistentvolumeclaims", ConfigMap: "configmaps", Secret: "secrets", NetworkPolicy: "networkpolicies", Job: "jobs", CronJob: "cronjobs", ServiceAccount: "serviceaccounts" };
/** The REST path of a namespaced object (or its collection, without a name). */
export function objectPath(o: { apiVersion: string; kind: string; metadata: { name?: string; namespace?: string } }, named = true) {
  const plural = PLURAL[o.kind];
  if (!plural) throw new Error(`no REST path for kind ${o.kind}`);
  const group = o.apiVersion.includes("/") ? `/apis/${o.apiVersion}` : `/api/${o.apiVersion}`;
  return `${group}/namespaces/${o.metadata.namespace}/${plural}${named ? `/${o.metadata.name}` : ""}`;
}

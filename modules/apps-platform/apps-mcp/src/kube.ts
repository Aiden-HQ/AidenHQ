// The Kubernetes API as apps-mcp's own ServiceAccount (hosted: AIDENHQ_RUNTIME=kubernetes), over fetch and Node's built-in
// WebSocket with no client library. The token is re-read on every call (the kubelet rotates the projected file); the
// cluster's CA comes in through NODE_EXTRA_CA_CERTS (the chart sets it). AIDENHQ_KUBE_API points it at another server.
import { readFileSync } from "node:fs";

export type KubeObject = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string> }; [k: string]: any };
export interface Kube {
  request<T = any>(method: string, path: string, body?: unknown, contentType?: string): Promise<{ status: number; json: T }>;
  /** Server-side apply, field manager `apps-mcp`, forced. */
  apply(obj: KubeObject): Promise<KubeObject>;
  /** A delete that is a no-op when the object is gone. */
  remove(path: string): Promise<void>;
  /** A command in a pod's container: its combined output (the tail) and exit code; stdin when given. `stdout`: also its
   * whole stdout (up to 64 MB: a render's screenshot), never mixed with stderr. */
  exec(pod: string, container: string, argv: string[], o?: { input?: string; timeoutMs?: number; stdout?: boolean }): Promise<{ code: number; out: string; stdout: string; timedOut?: boolean }>;
  /** A container's log text. */
  log(pod: string, container: string, tail: number): Promise<string>;
  namespace: string;
}

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
const PLURAL: Record<string, string> = { Deployment: "deployments", Service: "services", Job: "jobs", CiliumNetworkPolicy: "ciliumnetworkpolicies", HTTPRoute: "httproutes", Pod: "pods" };
export function objectPath(o: { apiVersion: string; kind: string; metadata: { name?: string; namespace?: string } }, named = true) {
  const plural = PLURAL[o.kind] ?? (() => { throw new Error(`no REST path for kind ${o.kind}`); })();
  return `${o.apiVersion.includes("/") ? `/apis/${o.apiVersion}` : `/api/${o.apiVersion}`}/namespaces/${o.metadata.namespace}/${plural}${named ? `/${o.metadata.name}` : ""}`;
}

export function kubeClient({ namespace, base = process.env.AIDENHQ_KUBE_API || `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT || 443}`, tokenFile = `${SA}/token` }: { namespace: string; base?: string; tokenFile?: string }): Kube {
  const tls = base.startsWith("https:");
  const token = () => { if (!tls) return undefined; try { return readFileSync(tokenFile, "utf8").trim(); } catch { return undefined; } };
  async function request<T>(method: string, path: string, body?: unknown, contentType = "application/json") {
    const t = token();
    const res = await fetch(`${base}${path}`, { method, headers: { accept: "application/json", ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body !== undefined ? { "content-type": contentType } : {}) }, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = { message: text.slice(0, 300) }; }
    return { status: res.status, json: json as T };
  }
  const fail = (what: string, r: { status: number; json: any }) => new Error(`${what}: ${r.status} ${String(r.json?.message ?? "").slice(0, 300)}`);
  const pods = `/api/v1/namespaces/${namespace}/pods`;
  return {
    namespace,
    request,
    async apply(obj) {
      const r = await request<KubeObject>("PATCH", `${objectPath(obj)}?fieldManager=apps-mcp&force=true`, obj, "application/apply-patch+yaml");
      if (r.status >= 300) throw fail(`apply ${obj.kind} ${obj.metadata.name}`, r);
      return r.json;
    },
    async remove(path) {
      const r = await request("DELETE", path, { kind: "DeleteOptions", apiVersion: "v1", propagationPolicy: "Background" });
      if (r.status >= 300 && r.status !== 404) throw fail(`DELETE ${path}`, r);
    },
    async log(pod, container, tail) {
      const t = token();
      const res = await fetch(`${base}${pods}/${pod}/log?container=${encodeURIComponent(container)}&tailLines=${tail}`, { headers: t ? { authorization: `Bearer ${t}` } : {}, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`log ${pod}/${container}: ${res.status}`);
      return res.text();
    },
    exec(pod, container, argv, { input, timeoutMs = 60_000, stdout: whole = false } = {}) {
      const q = new URLSearchParams([["container", container], ...argv.map((a) => ["command", a]), ["stdout", "1"], ["stderr", "1"], ...(input !== undefined ? [["stdin", "1"]] : [])]);
      const t = token();
      const ws = new WebSocket(`${base.replace(/^http/, "ws")}${pods}/${pod}/exec?${q}`, ["v5.channel.k8s.io", ...(t ? [`base64url.bearer.authorization.k8s.io.${Buffer.from(t).toString("base64url")}`] : [])]);
      ws.binaryType = "arraybuffer";
      let out = "", status: any, timedOut = false;
      const stdout: Buffer[] = [];
      let kept = 0;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { timedOut = true; ws.close(); }, timeoutMs);
        ws.onopen = () => {
          if (input === undefined) return;
          ws.send(Buffer.concat([Buffer.from([0]), Buffer.from(input)]));
          ws.send(Buffer.from([255, 0])); // v5: stdin closed
        };
        ws.onmessage = (e) => {
          const b = Buffer.from(e.data as ArrayBuffer);
          if (b[0] === 1 && whole && (kept += b.length) <= 64 << 20) stdout.push(b.subarray(1));
          if (b[0] === 1 || b[0] === 2) out = (out + b.subarray(1).toString()).slice(-200_000);
          else if (b[0] === 3) status = JSON.parse(b.subarray(1).toString());
        };
        ws.onerror = () => {}; // onclose follows and decides
        ws.onclose = (e) => {
          clearTimeout(timer);
          if (timedOut) return resolve({ code: 124, out, stdout: Buffer.concat(stdout).toString(), timedOut: true });
          if (!status) return reject(new Error(`exec in ${pod}/${container} ended without a status (${e.code})${out ? `: ${out.slice(-300)}` : ""}`));
          if (kept > 64 << 20) return reject(new Error(`exec in ${pod}/${container}: stdout passed 64 MB`));
          resolve({ code: status.status === "Success" ? 0 : Number(status.details?.causes?.find((c: any) => c.reason === "ExitCode")?.message ?? 1), out, stdout: Buffer.concat(stdout).toString() });
        };
      });
    },
  };
}

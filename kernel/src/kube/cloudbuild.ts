// Hosted image builds (AIDENHQ_RUNTIME=kubernetes, docs/design/hosted.md): the platform's build broker builds each staged
// context and the pushed digest is what deploys. The kernel holds no cloud credential: it shows the broker its projected
// service account token, and the broker derives the upload, the image path and the steps from the namespace that token names.
import { spawn } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { LocalBuild } from "../../../scripts/compiler/services.ts";

/** The chart's projected token (audience aidenhq-builds); kubelet rotates the file, so it is read per request. */
const TOKEN_FILE = "/var/run/secrets/aidenhq-builds/token";
const BUILD_S = 30 * 60, BROKER_DOWN_MS = 5 * 60_000;
const fail = (msg: string, extra: { build?: boolean } = {}): never => { throw Object.assign(new Error(`local image: ${msg}`), extra); };

export type BrokerDeps = { url: string; token?: () => string; fetch?: typeof fetch; pollMs?: number };

export function brokerBuild(d: BrokerDeps) {
  const f = d.fetch ?? fetch, pollMs = d.pollMs ?? 5000;
  const token = d.token ?? (() => readFileSync(TOKEN_FILE, "utf8").trim());
  const sleep = () => new Promise((ok) => setTimeout(ok, pollMs));
  // Every broker call is bounded, and a broker that is down or restarting (a redeploy: no answer, or 5xx) is waited out for
  // 5 minutes; a refusal (4xx) is final. A retried submit may start a second identical build, which only costs its minutes.
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    for (const since = Date.now(); ; await sleep()) {
      let status: number | undefined;
      try {
        const r = await f(`${d.url}${path}`, { ...init, signal: AbortSignal.timeout(60_000), headers: { ...init.headers, authorization: `Bearer ${token()}` } });
        if (r.ok) return (await r.json()) as T;
        status = r.status;
        const msg = `the build broker answered ${r.status}: ${(await r.text()).slice(0, 300)}`;
        if (status < 500 || Date.now() - since > BROKER_DOWN_MS) fail(msg);
      } catch (e) {
        if (status !== undefined || Date.now() - since > BROKER_DOWN_MS) throw e;
      }
    }
  };
  return async (b: LocalBuild, ctxDir: string): Promise<{ image: string; digest: string }> => {
    const up = await api<{ object: string; url: string; headers: Record<string, string> }>("/v1/builds/uploads", { method: "POST" });
    // Staged as a file and streamed from it: a context never sits in the kernel's memory.
    const tmp = mkdtempSync(join(tmpdir(), "ctx-")), tgz = join(tmp, "ctx.tgz");
    try {
      await new Promise<void>((done, no) => {
        const t = spawn("tar", ["-czf", tgz, "-C", ctxDir, "."], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        t.stderr.on("data", (c) => (err += c));
        t.on("error", no);
        t.on("close", (code) => (code === 0 ? done() : no(new Error(`tar exited ${code}: ${err.slice(-200)}`))));
      });
      const r = await f(up.url, { method: "PUT", signal: AbortSignal.timeout(15 * 60_000), headers: { ...up.headers, "content-length": String(statSync(tgz).size) }, body: Readable.toWeb(createReadStream(tgz)) as ReadableStream, duplex: "half" } as RequestInit);
      if (!r.ok) fail(`${b.service}: the context upload answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    const { id } = await api<{ id: string }>("/v1/builds", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ object: up.object, service: b.service }) });
    // The deadline starts when the build does: a queued build waits for a worker, and Cloud Build expires it itself (EXPIRED).
    let end = 0;
    for (;; await sleep()) {
      if (end && Date.now() > end) fail(`${b.service}: the build didn't end in time (build ${id})`);
      const r = await api<{ status: string; detail?: string; image?: string; digest?: string }>(`/v1/builds/${encodeURIComponent(id)}`);
      if (r.status === "SUCCESS") {
        if (!/^sha256:[0-9a-f]{64}$/.test(String(r.digest)) || !r.image?.endsWith(`/${b.service}@${r.digest}`)) fail(`${b.service}: the build pushed no image digest (build ${id})`);
        return { image: r.image!, digest: r.digest! };
      }
      // FAILURE and TIMEOUT are the commit's own; an internal error, a cancel or an expiry is Google's or the owner's.
      if (["FAILURE", "TIMEOUT", "INTERNAL_ERROR", "CANCELLED", "EXPIRED"].includes(r.status)) fail(`${b.service}: the build ${String(r.status).toLowerCase()}: ${r.detail ?? ""} (build ${id}, see Cloud Logging)`, { build: r.status === "FAILURE" || r.status === "TIMEOUT" });
      if (!end && r.status !== "QUEUED" && r.status !== "PENDING") end = Date.now() + (BUILD_S + 300) * 1000;
    }
  };
}

/** The chart's `builds.brokerUrl` (kernel env AIDENHQ_BUILDS_BROKER) as the remote builder; unset, a build fails saying so. */
export function remoteBuilder(env: (k: string) => string | undefined) {
  const url = (env("AIDENHQ_BUILDS_BROKER") ?? "").replace(/\/+$/, "");
  const build = url ? brokerBuild({ url }) : undefined;
  return async (b: LocalBuild, ctxDir: string) => build ? build(b, ctxDir) : fail(`builds.brokerUrl isn't set, so this cluster has no image builds (${b.service} needs one)`);
}

/** What a hosted build never uses: a docker daemon and a launcher (the deps local-images.ts still names). */
export const noBox = async (): Promise<never> => fail("a hosted build uses no docker or build box");

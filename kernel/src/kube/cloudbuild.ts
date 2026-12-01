// Hosted image builds (AIDENHQ_RUNTIME=kubernetes, docs/design/hosted.md): a staged build context goes to a bucket, Cloud Build
// builds its Dockerfile as the build identity and pushes it to the builds repo, and the pushed digest is what deploys. The
// token is the kernel's own (Workload Identity, from the metadata server); nothing here touches a docker daemon.
import { spawn } from "node:child_process";
import { createReadStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { LocalBuild } from "../../../scripts/compiler/services.ts";

/** docker:28.0.4-cli (Docker Hub, published 2025-04-15): it builds with the docker socket Cloud Build mounts into a step. */
export const DOCKER_STEP = "docker@sha256:2bccc79fc5fed23d876bf244fa5fbe78c54bf6b6145a9483604306fd797237d5";
const TIMEOUT_S = 30 * 60;
const METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const fail = (msg: string, build = false): never => { throw Object.assign(new Error(`local image: ${msg}`), build ? { build: true } : {}); };

export type CloudBuildDeps = {
  project: string; bucket: string;
  /** `<region>-docker.pkg.dev/<project>/<repo>`: images land at `<repo>/<instance>/<service>`. */
  repo: string; serviceAccount: string; instance: string;
  token?: () => Promise<string>; fetch?: typeof fetch; pollMs?: number;
};

export function cloudBuild(d: CloudBuildDeps) {
  const f = d.fetch ?? fetch, pollMs = d.pollMs ?? 5000;
  const location = /^([a-z0-9-]+)-docker\.pkg\.dev\//.exec(d.repo)?.[1] ?? fail(`builds.repo ${d.repo} isn't an Artifact Registry repository`);
  const token = d.token ?? (async () => ((await (await f(METADATA, { headers: { "Metadata-Flavor": "Google" } })).json()) as { access_token: string }).access_token);
  const api = async (url: string, init: RequestInit = {}) => {
    const r = await f(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${await token()}` } });
    if (!r.ok) fail(`${new URL(url).host} answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return (await r.json()) as any;
  };
  return async (b: LocalBuild, ctxDir: string): Promise<{ image: string; digest: string }> => {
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
      const object = `${d.instance}/${b.service}-${b.input}.tgz`;
      await api(`https://storage.googleapis.com/upload/storage/v1/b/${d.bucket}/o?uploadType=media&name=${encodeURIComponent(object)}`, { method: "POST", headers: { "content-type": "application/gzip", "content-length": String(statSync(tgz).size) }, body: Readable.toWeb(createReadStream(tgz)) as ReadableStream, duplex: "half" } as RequestInit);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    const object = `${d.instance}/${b.service}-${b.input}.tgz`;
    const name = `${d.repo}/${d.instance}/${b.service}`, tag = `${name}:${b.input}`;
    const builds = `https://cloudbuild.googleapis.com/v1/projects/${d.project}/locations/${location}/builds`;
    const op = await api(builds, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: { storageSource: { bucket: d.bucket, object } },
        steps: [{ name: DOCKER_STEP, entrypoint: "docker", args: ["build", "-t", tag, "-f", "Dockerfile", "."] }],
        images: [tag], serviceAccount: `projects/${d.project}/serviceAccounts/${d.serviceAccount}`,
        options: { logging: "CLOUD_LOGGING_ONLY" }, timeout: `${TIMEOUT_S}s`,
      }),
    });
    const id = op?.metadata?.build?.id ?? fail(`${b.service}: Cloud Build named no build`);
    for (const end = Date.now() + (TIMEOUT_S + 300) * 1000; ;) {
      const r = await api(`${builds}/${id}`);
      if (r.status === "SUCCESS") {
        const digest = r.results?.images?.[0]?.digest;
        if (!/^sha256:[0-9a-f]{64}$/.test(String(digest))) fail(`${b.service}: Cloud Build pushed no image digest`);
        return { image: `${name}@${digest}`, digest };
      }
      // FAILURE and TIMEOUT are the commit's own; an internal error, a cancel or an expiry is Google's or the owner's.
      if (["FAILURE", "TIMEOUT", "INTERNAL_ERROR", "CANCELLED", "EXPIRED"].includes(r.status)) fail(`${b.service}: the build ${String(r.status).toLowerCase()}: ${String(r.statusDetail ?? "").slice(0, 300)} (build ${id}, see Cloud Logging)`, r.status === "FAILURE" || r.status === "TIMEOUT");
      if (Date.now() > end) fail(`${b.service}: the build didn't end in time (build ${id})`);
      await new Promise((ok) => setTimeout(ok, pollMs));
    }
  };
}

/** The chart's `builds` (kernel env AIDENHQ_BUILDS) as a remote builder: a missing key fails naming `builds.<key>`. */
export function remoteBuilder(env: (k: string) => string | undefined) {
  const c = JSON.parse(env("AIDENHQ_BUILDS") || "{}") as Record<string, string>;
  for (const k of ["project", "bucket", "repo", "serviceAccount"]) if (!c[k]) fail(`builds.${k} isn't set, and this instance builds an image`);
  return cloudBuild({ project: c.project!, bucket: c.bucket!, repo: c.repo!, serviceAccount: c.serviceAccount!, instance: env("AIDENHQ_INSTANCE") || fail("AIDENHQ_INSTANCE isn't set") });
}

/** What a hosted build never uses: a docker daemon and a launcher (the deps local-images.ts still names). */
export const noBox = async (): Promise<never> => fail("a hosted build uses no docker or build box");

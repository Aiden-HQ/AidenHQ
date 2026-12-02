// A hosted build (kube/cloudbuild.ts through local-images.ts `remote`): the staged context goes to the broker's signed URL,
// the broker's pushed digest is what the artifact record keeps, and no docker daemon or build box is ever called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { generateCompose } from "../../scripts/compiler/services.ts";
import { BUILDER_IMAGE, HOSTED_BUILDER, builderOf } from "../../services/computer/builder.ts";
import { brokerBuild, remoteBuilder } from "../src/kube/cloudbuild.ts";
import { ensureLocalImages, ensureUploadedImage, type Artifact } from "../src/local-images.ts";

const PIN = "node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const DIGEST = `sha256:${"d".repeat(64)}`;
const REPO = "europe-west2-docker.pkg.dev/p/builds/aidenhq-alice";

test("a hosted build goes through the broker, records the pushed digest and never calls docker", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloudbuild-"));
  const inst = join(root, "instance"), svc = join(inst, "modules/echo/service");
  mkdirSync(svc, { recursive: true });
  writeFileSync(join(svc, "Dockerfile"), `FROM ${PIN}\nCOPY . /app\n`);
  const git = (...a: string[]) => execFileSync("git", ["-C", inst, ...a], { encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "echo");
  const g = generateCompose("echo", { services: { run: { svc: { build: "./service" } } } }, { root: join(inst, "modules/echo"), instance: { dir: inst, builder: HOSTED_BUILDER } });

  const seen: { method: string; path: string; auth?: string; type?: string; body: Buffer }[] = [];
  const statuses = ["QUEUED", "WORKING", "SUCCESS"];
  let submitted: { object: string; service: string } | undefined;
  const broker = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const path = req.url ?? "", body = Buffer.concat(chunks);
    seen.push({ method: req.method!, path, auth: req.headers.authorization, type: req.headers["content-type"], body });
    const json = (j: unknown) => res.end(JSON.stringify(j));
    // A broker mid-redeploy answers 503 once; the kernel waits it out.
    if (path === "/v1/builds/uploads" && !seen.some((s, i) => i < seen.length - 1 && s.path === path)) { res.statusCode = 503; return res.end("restarting"); }
    if (path === "/v1/builds/uploads") return json({ object: "aidenhq-alice/abc.tgz", url: `http://127.0.0.1:${port}/upload?sig`, headers: { "content-type": "application/gzip" } });
    if (path === "/upload?sig") return res.end();
    if (path === "/v1/builds") { submitted = JSON.parse(body.toString()); return json({ id: "b1" }); }
    const status = statuses.shift()!;
    return json(status === "SUCCESS" ? { status, detail: "", image: `${REPO}/${submitted!.service}@${DIGEST}`, digest: DIGEST } : { status, detail: "" });
  });
  await new Promise<void>((r) => broker.listen(0, "127.0.0.1", r));
  const port = (broker.address() as { port: number }).port;
  try {
    const remote = brokerBuild({ url: `http://127.0.0.1:${port}`, token: () => "kt", pollMs: 0 });
    const nodocker = async () => { throw new Error("docker was called"); };
    const store = join(root, "store");
    const deps = { instanceDir: inst, commit: git("rev-parse", "HEAD"), workDir: join(root, "work"), store, call: nodocker, docker: nodocker, remote };
    const plan = { builder: HOSTED_BUILDER, builds: g.localBuilds };

    assert.equal((await ensureLocalImages(plan, deps)).built.length, 1);
    const b = g.localBuilds[0]!;
    const rec = JSON.parse(readFileSync(join(store, `${b.service}@${b.tag.split(":")[1]}.json`), "utf8")) as Artifact;
    assert.deepEqual([rec.digest, rec.image], [DIGEST, `${REPO}/${b.service}@${DIGEST}`]);
    assert.deepEqual(submitted, { object: "aidenhq-alice/abc.tgz", service: b.service });
    // The broker calls carry the kernel's token; the signed URL gets the context with exactly the broker's headers.
    assert.ok(seen.filter((s) => s.path.startsWith("/v1/")).every((s) => s.auth === "Bearer kt"));
    const put = seen.find((s) => s.path === "/upload?sig")!;
    assert.deepEqual([put.method, put.auth, put.type], ["PUT", undefined, "application/gzip"]);
    assert.match(gunzipSync(put.body).toString("latin1"), /Dockerfile/);
    // The record answers the next apply: nothing is uploaded or built again.
    const before = seen.length;
    assert.deepEqual((await ensureLocalImages(plan, deps)).present, [b.tag]);
    assert.equal(seen.length, before);
    // A release that moves BuildKit's pin names the same hosted builder, so the same tag and record: still nothing built.
    assert.equal(builderOf((k) => ({ AIDENHQ_RUNTIME: "kubernetes" })[k]), HOSTED_BUILDER);
    assert.notEqual(builderOf(() => undefined), HOSTED_BUILDER);
    // An app redeploy or rollback sends the same content again (ensureUploadedImage): the recorded digest answers it.
    const dir = join(root, "upload");
    mkdirSync(dir);
    writeFileSync(join(dir, "Dockerfile"), `FROM ${PIN}\nCOPY . /app\n`);
    const o = { module: "echo", service: "app-x-web", dir, builder: HOSTED_BUILDER }, up = { ...deps, remote: ((b, c) => (builds++, remote(b, c))) as typeof remote };
    let builds = 0;
    statuses.push("SUCCESS", "SUCCESS");
    const first = await ensureUploadedImage(o, up);
    assert.equal(await ensureUploadedImage(o, up), first);
    assert.equal(builds, 1);
    writeFileSync(join(dir, "x"), "changed");
    await ensureUploadedImage(o, up);
    assert.equal(builds, 2);
  } finally { broker.close(); }
});

test("without builds.brokerUrl a build fails saying so", async () => {
  const remote = remoteBuilder(() => undefined);
  await assert.rejects(remote({ service: "echo-svc", module: "echo", context: ".", hash: "h", input: "i", tag: "t" }, "/nonexistent"), /builds\.brokerUrl isn't set.*echo-svc/);
});

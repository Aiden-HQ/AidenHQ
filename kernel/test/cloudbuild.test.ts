// A hosted build (kube/cloudbuild.ts through local-images.ts `remote`): the staged context goes to the bucket, Cloud Build's
// pushed digest is what the artifact record keeps, and no docker daemon or build box is ever called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCompose } from "../../scripts/compiler/services.ts";
import { BUILDER_IMAGE } from "../../services/computer/builder.ts";
import { cloudBuild } from "../src/kube/cloudbuild.ts";
import { ensureLocalImages, type Artifact } from "../src/local-images.ts";

const PIN = "node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const DIGEST = `sha256:${"d".repeat(64)}`;

test("a hosted build records the pushed digest and never calls docker", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloudbuild-"));
  const inst = join(root, "instance"), svc = join(inst, "modules/echo/service");
  mkdirSync(svc, { recursive: true });
  writeFileSync(join(svc, "Dockerfile"), `FROM ${PIN}\nCOPY . /app\n`);
  const git = (...a: string[]) => execFileSync("git", ["-C", inst, ...a], { encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "echo");
  const g = generateCompose("echo", { services: { run: { svc: { build: "./service" } } } }, { root: join(inst, "modules/echo"), instance: { dir: inst, builder: BUILDER_IMAGE } });

  const calls: { url: string; body?: unknown }[] = [];
  let polls = 0;
  const fake = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    const ok = (j: unknown) => new Response(JSON.stringify(j));
    if (url.includes("storage.googleapis.com")) return ok({});
    if (init.method === "POST") return ok({ metadata: { build: { id: "b1" } } });
    return ok(++polls < 2 ? { status: "WORKING" } : { status: "SUCCESS", results: { images: [{ digest: DIGEST }] } });
  }) as unknown as typeof fetch;
  const remote = cloudBuild({ project: "p", bucket: "bk", repo: "europe-west2-docker.pkg.dev/p/aidenhq-builds", serviceAccount: "build@p.iam.gserviceaccount.com", instance: "alice", token: async () => "t", fetch: fake, pollMs: 0 });
  const nodocker = async () => { throw new Error("docker was called"); };
  const store = join(root, "store");
  const deps = { instanceDir: inst, commit: git("rev-parse", "HEAD"), workDir: join(root, "work"), store, call: nodocker, docker: nodocker, remote };
  const plan = { builder: BUILDER_IMAGE, builds: g.localBuilds };

  assert.equal((await ensureLocalImages(plan, deps)).built.length, 1);
  const b = g.localBuilds[0]!;
  const rec = JSON.parse(readFileSync(join(store, `${b.service}@${b.tag.split(":")[1]}.json`), "utf8")) as Artifact;
  assert.equal(rec.digest, DIGEST);
  assert.equal(rec.image, `europe-west2-docker.pkg.dev/p/aidenhq-builds/alice/${b.service}@${DIGEST}`);
  const create = calls.find((c) => c.url.endsWith("/locations/europe-west2/builds"))!.body as { images: string[]; serviceAccount: string };
  assert.deepEqual([create.images, create.serviceAccount], [[`europe-west2-docker.pkg.dev/p/aidenhq-builds/alice/${b.service}:${b.input}`], "projects/p/serviceAccounts/build@p.iam.gserviceaccount.com"]);
  // The record answers the next apply: nothing is uploaded or built again.
  const before = calls.length;
  assert.deepEqual((await ensureLocalImages(plan, deps)).present, [b.tag]);
  assert.equal(calls.length, before);
});

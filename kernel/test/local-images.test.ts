// An instance-repo service, end to end: compiled to a content tag (scripts/compiler/services.ts), then built by
// local-images.ts from `git archive` of the exact commit through a stand-in launcher (its /build writes the box's tarball and
// metadata) and a stand-in docker that records each call. The artifact record binds the source, the input hash and the
// loaded digest; a dirty checkout, a tarball naming another image's tag and a failed build each stop before `docker load`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCompose } from "../../scripts/compiler/services.ts";
import { checkout } from "../../scripts/compiler/sources.ts";
import { BUILDER_IMAGE } from "../../services/computer/builder.ts";
import { ensureLocalImages, previewImages, savedImageProblems, type Artifact } from "../src/local-images.ts";

const PIN = "node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const MANIFEST = `sha256:${"a".repeat(64)}`, CONFIG = `sha256:${"c".repeat(64)}`;

/** A ustar archive of these files (a box's docker-archive). */
function tarOf(files: Record<string, string>) {
  const blocks: Buffer[] = [];
  for (const [name, body] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0, "latin1");
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(Buffer.byteLength(body).toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136); h.write("0", 156); h.write("ustar\0", 257); h.write("00", 263);
    h.fill(" ", 148, 156);
    h.write((h.reduce((a, b) => a + b, 0)).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
    data.write(body);
    blocks.push(h, data);
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
const archiveNaming = (tag: string) => tarOf({
  "manifest.json": JSON.stringify([{ Config: `blobs/sha256/${"c".repeat(64)}`, RepoTags: [tag], Layers: [] }]),
  "index.json": JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: MANIFEST, annotations: { "io.containerd.image.name": `docker.io/${tag}`, "org.opencontainers.image.ref.name": tag.split(":")[1] } }] }),
  "oci-layout": '{"imageLayoutVersion":"1.0.0"}',
  [`blobs/sha256/${"c".repeat(64)}`]: "{}",
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "local-images-"));
  const inst = join(root, "instance"), svc = join(inst, "modules/echo/service");
  mkdirSync(join(svc, "src"), { recursive: true });
  writeFileSync(join(svc, "Dockerfile"), `FROM ${PIN}\nCOPY . /app\nCMD ["/app/run.sh"]\n`);
  writeFileSync(join(svc, "run.sh"), "#!/bin/sh\nexec node /app/src/main.ts\n");
  chmodSync(join(svc, "run.sh"), 0o755);
  writeFileSync(join(svc, "src/main.ts"), "console.log('echo')\n");
  const git = (...a: string[]) => execFileSync("git", ["-C", inst, ...a], { encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "echo");
  const compile = () => generateCompose("echo", { services: { run: { svc: { build: "./service" } } } }, { root: join(inst, "modules/echo"), instance: { dir: inst, builder: BUILDER_IMAGE } });
  return { root, inst, svc, commit: git("rev-parse", "HEAD"), compile };
}

/** A stand-in launcher and docker: `box` decides what the build box leaves in its out folder and how it exits. */
function host(workDir: string, box: (o: { ctx: string; out: string; tag: string }) => number) {
  const calls: { route: string; body: Record<string, unknown> }[] = [], docker: string[][] = [];
  const exits = new Map<string, number>(), loaded = new Set<string>();
  const call = async (route: string, body: Record<string, unknown>) => {
    calls.push({ route, body });
    if (route === "/build") {
      const dir = join(workDir, "builds", String(body.build));
      exits.set("box-1", box({ ctx: join(dir, "ctx"), out: join(dir, "out"), tag: String(body.tag) }));
      return { container: "box-1" };
    }
    return { released: true };
  };
  const run = async (args: string[]) => {
    docker.push(args);
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    if (args[0] === "image" && args[1] === "inspect" && args.at(-1) === BUILDER_IMAGE) return ok("[]");
    if (args[0] === "wait") return ok(`${exits.get(args[1]!)}\n`);
    if (args[0] === "logs") return ok("#7 [2/2] RUN apt-get install\nE: the build stopped\n");
    if (args[0] === "load") { const tag = (JSON.parse(execFileSync("tar", ["-xOf", args[2]!, "manifest.json"], { encoding: "utf8" })) as { RepoTags: string[] }[])[0]!.RepoTags[0]!; loaded.add(tag); return ok(`Loaded image: ${tag}\n`); }
    if (args[0] === "image" && args[1] === "inspect") return loaded.has(args.at(-1)!) ? ok(args[3]!.includes("aidenhq.local") ? `${MANIFEST} 1` : MANIFEST) : { exitCode: 1, stdout: "", stderr: "No such image" };
    return { exitCode: 1, stdout: "", stderr: `unexpected docker ${args.join(" ")}` };
  };
  return { calls, docker, call, run };
}
const goodBox = ({ ctx, out, tag }: { ctx: string; out: string; tag: string }) => {
  // The box sees the commit's bytes and modes.
  assert.equal(statSync(join(ctx, "run.sh")).mode & 0o111, 0o111);
  writeFileSync(join(out, "image.tar"), archiveNaming(tag));
  writeFileSync(join(out, "meta.json"), JSON.stringify({ "containerimage.digest": MANIFEST, "containerimage.config.digest": CONFIG }));
  return 0;
};

test("an instance service compiles to its content tag, builds once from the commit in a box, and records its artifact", async () => {
  const f = fixture();
  const g = f.compile();
  const s = g.services["echo-svc"]!;
  assert.equal(s.build, undefined);
  assert.equal(s.pull_policy, "never");
  assert.match(String(s.image), /^aidenhq-local\/echo-svc:[0-9a-f]{16}$/);
  assert.deepEqual(g.localBuilds.map((b) => [b.context, b.tag]), [["modules/echo/service", s.image]]);
  const work = join(f.root, "work"), store = join(f.root, "store");
  const h = host(work, goodBox);
  const deps = { instanceDir: f.inst, commit: f.commit, workDir: work, store, call: h.call, docker: h.run };
  const plan = { builder: BUILDER_IMAGE, builds: g.localBuilds };
  assert.deepEqual(await ensureLocalImages(plan, deps), { built: [s.image], present: [] });
  assert.deepEqual(h.calls.map((c) => c.route), ["/build", "/job/release"]);
  assert.equal(h.calls[1]!.body.destroy, true);
  const rec = JSON.parse(readFileSync(join(store, `echo-svc@${String(s.image).split(":")[1]}.json`), "utf8")) as Artifact;
  assert.deepEqual([rec.source, rec.input, rec.digest, rec.builder], [{ repo: null, commit: f.commit, path: "modules/echo/service" }, g.localBuilds[0]!.input, MANIFEST, BUILDER_IMAGE]);
  // Present while its tag names the recorded digest: nothing is built again.
  assert.deepEqual(await ensureLocalImages(plan, deps), { built: [], present: [s.image] });
  assert.equal(h.calls.length, 2);
  // The tag moves with the context's modes, not only its bytes.
  chmodSync(join(f.svc, "src/main.ts"), 0o755);
  assert.notEqual(f.compile().services["echo-svc"]!.image, s.image);
});

test("a checkout whose context differs from the commit is refused before any box", async () => {
  const f = fixture();
  writeFileSync(join(f.svc, "untracked.txt"), "not committed\n");
  const h = host(join(f.root, "work"), goodBox);
  await assert.rejects(ensureLocalImages({ builder: BUILDER_IMAGE, builds: f.compile().localBuilds }, { instanceDir: f.inst, commit: f.commit, workDir: join(f.root, "work"), store: join(f.root, "store"), call: h.call, docker: h.run }), /differs from commit/);
  assert.equal(h.calls.length, 0);
});

test("a tarball naming another image's tag is refused before load; a failed build names the service, its log and libc6", async () => {
  const f = fixture();
  const plan = { builder: BUILDER_IMAGE, builds: f.compile().localBuilds };
  const hostile = host(join(f.root, "work"), ({ out }) => {
    writeFileSync(join(out, "image.tar"), archiveNaming("aidenhq/github-service:local"));
    writeFileSync(join(out, "meta.json"), JSON.stringify({ "containerimage.digest": MANIFEST }));
    return 0;
  });
  const deps = (h: ReturnType<typeof host>) => ({ instanceDir: f.inst, commit: f.commit, workDir: join(f.root, "work"), store: join(f.root, "store"), call: h.call, docker: h.run });
  await assert.rejects(ensureLocalImages(plan, deps(hostile)), /names \["aidenhq\/github-service:local"\]/);
  assert.ok(!hostile.docker.some((a) => a[0] === "load"));
  // An index key containerd would read case-insensitively ("Manifests") is refused too, before load.
  const folded = host(join(f.root, "work"), ({ out, tag }) => {
    writeFileSync(join(out, "image.tar"), tarOf({ "manifest.json": JSON.stringify([{ Config: "x", RepoTags: [tag], Layers: [] }]), "index.json": JSON.stringify({ manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", annotations: {} }], Manifests: [] }) }));
    writeFileSync(join(out, "meta.json"), JSON.stringify({ "containerimage.digest": MANIFEST }));
    return 0;
  });
  await assert.rejects(ensureLocalImages(plan, deps(folded)), /index\.json has a key Manifests/);
  assert.ok(!folded.docker.some((a) => a[0] === "load"));
  writeFileSync(join(f.svc, "Dockerfile"), `FROM ${PIN}\nRUN apt-get update && apt-get -y upgrade\n`);
  execFileSync("git", ["-C", f.inst, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", "upgrade"]);
  const failed = host(join(f.root, "work"), () => 137);
  const commit = execFileSync("git", ["-C", f.inst, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  await assert.rejects(ensureLocalImages({ builder: BUILDER_IMAGE, builds: f.compile().localBuilds }, { ...deps(failed), commit }), /echo-svc: the build failed: .*the build stopped.*libc6/s);
  assert.deepEqual(failed.calls.map((c) => c.route), ["/build", "/job/release"]);
});

test("a marketplace image is built only for the Library's preview, from its pinned commit, and runs only as the digest saved", async () => {
  const f = fixture();
  // The fixture's repository stands in for a marketplace: the module at its commit, fetched into the sources cache.
  const cacheDir = join(f.root, "sources"), at = { url: f.inst, path: "modules/echo", sha: f.commit, owned: true };
  const root = checkout(at, { cacheDir });
  const def = { services: { run: { svc: { build: "./service" } } } };
  const gen = (images: Record<string, string>) => generateCompose("echo", def, { root, remote: { ...at, builder: BUILDER_IMAGE, images } }).localBuilds;
  assert.throws(() => gen({}), /runs only as the image digest you save: install echo, or save its images again, from the Library/);
  const [b] = gen({ svc: MANIFEST });
  assert.deepEqual([b!.context, b!.from, b!.digest], ["modules/echo/service", { url: f.inst, sha: f.commit }, MANIFEST]);
  const work = join(f.root, "work"), store = join(f.root, "store");
  const h = host(work, goodBox);
  const deps = { instanceDir: "", commit: "", workDir: work, store, cacheDir, call: h.call, docker: h.run };
  const plan = { builder: BUILDER_IMAGE, builds: [b!] };
  // The apply never builds it (a new build is a new image): refused, no box.
  await assert.rejects(ensureLocalImages(plan, deps), /the image you saved .* isn't on this host/);
  assert.equal(h.calls.length, 0);
  assert.match(savedImageProblems([b!], store)[0]!, /not built here/);
  // The Library's preview builds it from the pinned commit and names its digest; then the saved digest runs.
  assert.deepEqual(await previewImages({ builder: BUILDER_IMAGE, builds: [{ ...b!, digest: undefined }] }, deps), { [b!.tag]: MANIFEST });
  const rec = JSON.parse(readFileSync(join(store, `${b!.tag.slice("aidenhq-local/".length).replace(":", "@")}.json`), "utf8")) as Artifact;
  assert.deepEqual(rec.source, { repo: f.inst, commit: f.commit, path: "modules/echo/service" });
  assert.deepEqual(await ensureLocalImages(plan, deps), { built: [], present: [b!.tag] });
  assert.deepEqual(savedImageProblems([b!], store), []);
  // Another digest saved (the owner saved another build): refused at the plan and at the apply until he saves this one.
  const other = { ...b!, digest: `sha256:${"b".repeat(64)}` };
  assert.match(savedImageProblems([other], store)[0]!, /echo-svc would run code whose image you haven't saved \(it is sha256:a+\): save echo's images again in the Library/);
  await assert.rejects(ensureLocalImages({ builder: BUILDER_IMAGE, builds: [other] }, deps), /it is sha256:a+, not the image you saved \(sha256:b+\)/);
  assert.equal(h.calls.filter((c) => c.route === "/build").length, 1);
});

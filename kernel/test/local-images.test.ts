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
import { ensureLocalImages, type Artifact } from "../src/local-images.ts";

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
    if (args[0] === "image" && args[1] === "inspect" && args.at(-1)!.startsWith("docker.io/moby/buildkit:")) return ok("[]");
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
  assert.deepEqual(await ensureLocalImages(plan, deps), { built: [s.image], present: [], rebuilt: [] });
  assert.deepEqual(h.calls.map((c) => c.route), ["/build", "/job/release"]);
  assert.equal(h.calls[1]!.body.destroy, true);
  const rec = JSON.parse(readFileSync(join(store, `echo-svc@${String(s.image).split(":")[1]}.json`), "utf8")) as Artifact;
  assert.deepEqual([rec.source, rec.input, rec.digest, rec.builder], [{ repo: null, commit: f.commit, path: "modules/echo/service" }, g.localBuilds[0]!.input, MANIFEST, BUILDER_IMAGE]);
  // Present while its tag names the recorded digest: nothing is built again.
  assert.deepEqual(await ensureLocalImages(plan, deps), { built: [], present: [s.image], rebuilt: [] });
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
  await assert.rejects(ensureLocalImages({ builder: BUILDER_IMAGE, builds: f.compile().localBuilds }, { ...deps(failed), commit }), (e: Error & { build?: boolean }) => /echo-svc: the build failed: .*the build stopped.*libc6/s.test(e.message) && e.build === true);
  assert.deepEqual(failed.calls.map((c) => c.route), ["/build", "/job/release"]);
});

test("a marketplace service builds in a box from the source its owner saved; another builder rebuilds it with no save", async () => {
  const f = fixture();
  // The fixture's repository stands in for a marketplace: the module at its commit, fetched into the sources cache.
  const cacheDir = join(f.root, "sources"), at = { url: f.inst, path: "modules/echo", sha: f.commit, owned: true };
  const root = checkout(at, { cacheDir });
  const def = { services: { run: { svc: { build: "./service" } } } };
  const gen = (inputs: Record<string, string>, builder = BUILDER_IMAGE) => generateCompose("echo", def, { root, remote: { ...at, builder, inputs } }).localBuilds;
  assert.throws(() => gen({}), /runs only the source you saved, and none is saved: install echo, or update it, from the Library/);
  assert.throws(() => gen({ svc: "e".repeat(64) }), /this one changed since/);
  const saved = f.compile().localBuilds[0]!.hash; // the same folder's content hash
  const [b] = gen({ svc: saved });
  assert.deepEqual([b!.context, b!.from, b!.hash], ["modules/echo/service", { url: f.inst, sha: f.commit }, saved]);
  const work = join(f.root, "work"), store = join(f.root, "store");
  const h = host(work, goodBox);
  const deps = { instanceDir: "", commit: "", workDir: work, store, cacheDir, call: h.call, docker: h.run };
  // Built from the pinned commit in the sources cache, recorded with its output digest (for audit).
  assert.deepEqual(await ensureLocalImages({ builder: BUILDER_IMAGE, builds: [b!] }, deps), { built: [b!.tag], present: [], rebuilt: [] });
  const rec = JSON.parse(readFileSync(join(store, `${b!.tag.slice("aidenhq-local/".length).replace(":", "@")}.json`), "utf8")) as Artifact;
  assert.deepEqual([rec.source, rec.digest], [{ repo: f.inst, commit: f.commit, path: "modules/echo/service" }, MANIFEST]);
  // A product release that moves the builder: the same saved source, a new tag, rebuilt with no save, and noted.
  const other = BUILDER_IMAGE.replace(/sha256:[0-9a-f]{64}/, `sha256:${"9".repeat(64)}`);
  const [next] = gen({ svc: saved }, other);
  assert.notEqual(next!.tag, b!.tag);
  assert.deepEqual(await ensureLocalImages({ builder: other, builds: [next!] }, deps), { built: [next!.tag], present: [], rebuilt: [{ module: "echo", service: "echo-svc", commit: f.commit }] });
});

test("a local module's app: only its own folder at its pin is built, in a box, under the compile's tag rule", async () => {
  const { appBuildOf, ensureContextImage } = await import("../src/local-images.ts");
  const f = fixture();
  const apps = [{ name: "echo-ui", module: "echo", source: "instance", path: "modules/echo", pin: f.commit }, { name: "warehouse", module: "warehouse", path: "modules/warehouse/apps/warehouse", pin: "0".repeat(40) }];
  const req = { app: "echo-ui", service: "web", context: "modules/echo/service", dockerfile: "Dockerfile", commit: f.commit };
  const below = (commit: string) => commit === "e".repeat(40); // a commit below the pin (an earlier healthy deploy)
  // A Compose name the image alphabet doesn't take keeps a distinct key: api_worker and api-worker never share a tag.
  const [under, hyphen] = [appBuildOf({ ...req, service: "api_worker" }, apps, below).service, appBuildOf({ ...req, service: "api-worker" }, apps, below).service];
  assert.match(under, /^app-echo-ui-api-worker-[0-9a-f]{8}$/);
  assert.equal(hyphen, "app-echo-ui-api-worker");
  assert.deepEqual(appBuildOf(req, apps, below), { module: "echo", service: "app-echo-ui-web", context: "modules/echo/service", commit: f.commit });
  assert.equal(appBuildOf({ ...req, commit: "e".repeat(40) }, apps, below).commit, "e".repeat(40), "a rollback below the pin builds");
  for (const [over, re] of [[{ app: "warehouse" }, /isn't a local module's app/], [{ commit: "f".repeat(40) }, /only at its pin .* or a commit below it/], [{ context: "modules/other" }, /a folder of its own path/], [{ context: "modules/echo/../../etc" }, /a folder of its own path/], [{ dockerfile: "Evil" }, /its context's Dockerfile/]] as const)
    assert.throws(() => appBuildOf({ ...req, ...over }, apps, below), (e: Error & { status?: number }) => e.status === 400 && re.test(e.message), JSON.stringify(over));
  const work = join(f.root, "work"), h = host(work, goodBox);
  const a = appBuildOf(req, apps, below);
  const tag = await ensureContextImage({ ...a, builder: BUILDER_IMAGE }, { instanceDir: f.inst, commit: a.commit, workDir: work, store: join(f.root, "store"), call: h.call, docker: h.run });
  assert.match(tag, /^aidenhq-local\/app-echo-ui-web:[0-9a-f]{16}$/);
  assert.deepEqual(h.calls.map((c) => c.route), ["/build", "/job/release"]);
});

test("a launcher not answering yet (a fresh install's, just starting) is waited for, then builds", async () => {
  const f = fixture();
  const work = join(f.root, "work"), h = host(work, goodBox);
  let refused = 2;
  const call = async (route: string, body: Record<string, unknown>) => { if (route === "/build" && refused-- > 0) throw new Error("connect ECONNREFUSED 10.231.0.1:8199"); return h.call(route, body); };
  const slept: number[] = [];
  const r = await ensureLocalImages({ builder: BUILDER_IMAGE, builds: f.compile().localBuilds }, { instanceDir: f.inst, commit: f.commit, workDir: work, store: join(f.root, "store"), call, docker: h.run, sleep: async (ms) => void slept.push(ms) });
  assert.equal(r.built.length, 1);
  assert.deepEqual(slept, [5000, 5000]);
});

test("a fresh install's first build makes the launcher's key, then puts the staged computers.json live; a running host is left", async () => {
  const { firstInstall } = await import("../src/local-images.ts");
  const root = mkdtempSync(join(tmpdir(), "first-install-")), config = join(root, "config"), next = join(root, "config.next"), secrets = join(root, "secrets");
  for (const d of [config, next, secrets]) mkdirSync(d);
  writeFileSync(join(secrets, "paperclip_auth_secret"), "x");
  writeFileSync(join(next, "computers.json"), JSON.stringify({ work_dir: "/w" }));
  writeFileSync(join(next, "local-builds.json"), "{}");
  assert.equal(firstInstall(join(next, "local-builds.json"), config, secrets), true);
  assert.match(readFileSync(join(secrets, "launcher_kernel_key"), "utf8"), /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(readFileSync(join(config, "computers.json"), "utf8")), { work_dir: "/w" });
  writeFileSync(join(next, "computers.json"), JSON.stringify({ work_dir: "/other" }));
  assert.equal(firstInstall(join(next, "local-builds.json"), config, secrets), false, "a live computers.json is never replaced before the switch");
  assert.deepEqual(JSON.parse(readFileSync(join(config, "computers.json"), "utf8")), { work_dir: "/w" });
});

test("a local app context the commit doesn't have is the commit's build failure; a lost box is the host's", async () => {
  const { ensureContextImage } = await import("../src/local-images.ts");
  const f = fixture();
  const work = join(f.root, "work"), h = host(work, goodBox);
  const deps = { instanceDir: f.inst, commit: f.commit, workDir: work, store: join(f.root, "store"), call: h.call, docker: h.run };
  await assert.rejects(ensureContextImage({ module: "echo", service: "app-x-web", context: "modules/echo/nowhere", builder: BUILDER_IMAGE }, deps), (e: Error & { build?: boolean }) => e.build === true && /isn't a folder of commit/.test(e.message));
  await assert.rejects(ensureContextImage({ module: "echo", service: "app-x-web", context: "modules/echo/service/Dockerfile", builder: BUILDER_IMAGE }, deps), (e: Error & { build?: boolean }) => e.build === true && /isn't a folder of commit/.test(e.message), "a file is no build context");
  const lost = async (args: string[]) => (args[0] === "wait" ? { exitCode: 1, stdout: "", stderr: "Error response from daemon: No such container" } : h.run(args));
  await assert.rejects(ensureContextImage({ module: "echo", service: "app-x-web", context: "modules/echo/service", builder: BUILDER_IMAGE }, { ...deps, docker: lost }), (e: Error & { build?: boolean }) => !e.build && /build box was lost/.test(e.message));
});

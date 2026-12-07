// ops/vm/setup.sh's gitleaks block: the host builds gitleaks 8.30.1 from source with the computer image's recipe (go 1.26.11,
// brotli 1.3.0, klauspost/compress 1.20.4, x/text 0.44.0) instead of the release tarball, whose go1.24.11 stdlib and old deps
// carry fixable advisories. The Go toolchain is extracted into the temp build dir only and removed after the build, so GOROOT
// (whose own go.mod files carry advisories) never stays under the install dir. The block is sliced verbatim from setup.sh and
// run against stubs in a temp tree: a fake Go archive whose `go` "builds" a gitleaks stub carrying embedded build metadata, as
// the real binary does. No root, no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
const pins = JSON.parse(readFileSync(join(repo, "ops/vm/pins.json"), "utf8"));
const start = setup.indexOf("# gitleaks, the `secrets` check");
const end = setup.indexOf("\n# Distro updates, after the holds", start);
assert.ok(start > 0 && end > start, "the gitleaks block is still in ops/vm/setup.sh");
const block = setup.slice(start, end);

const GO = pins.go.version;
const COMPLIANT_META = [
  `/gitleaks: go${GO}`,
  "\tdep\tgithub.com/andybalholm/brotli\tv1.3.0\th1:x",
  "\tdep\tgithub.com/klauspost/compress\tv1.20.4\th1:x",
  "\tdep\tgolang.org/x/text\tv0.44.0\th1:x",
  "\tdep\tgolang.org/x/crypto\tv0.59.0\th1:x",
].join("\n");
// The v8.30.1 release binary: the same version string, the old toolchain and deps.
const RELEASE_META = [
  "/gitleaks: go1.24.11",
  "\tdep\tgithub.com/andybalholm/brotli\tv1.1.2-pre\th1:x",
  "\tdep\tgithub.com/klauspost/compress\tv1.17.11\th1:x",
  "\tdep\tgolang.org/x/text\tv0.22.0\th1:x",
  "\tdep\tgithub.com/klauspost/compress\tv1.17.11\th1:x",
  "\tdep\tgolang.org/x/crypto\tv0.35.0\th1:x",
].join("\n");

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const recipeDir = join(repo, "services/computer/image/gitleaks");
// The stamp setup writes after a build: the installed binary's sha256, the toolchain and the hash of the shared go.mod+go.sum.
const stamp = (binary: string) => `${createHash("sha256").update(binary).digest("hex")} go${GO} ${createHash("sha256").update(readFileSync(join(recipeDir, "go.mod"))).update(readFileSync(join(recipeDir, "go.sum"))).digest("hex")}`;

// A gitleaks stub: `version` prints 8.30.1; its build metadata is the lines after `#META`, as `go version -m` reads it out of a
// real binary. A file with no `#META` is unreadable metadata.
function gitleaksStub(version: string, meta?: string) {
  return `#!/bin/bash\n[ "$1" = version ] && echo ${version}\nexit 0\n${meta === undefined ? "" : `#META\n${meta}\n`}`;
}

const FAKE_GO = `#!/bin/bash
log="\${FAKE_GO_LOG:-/dev/null}"
if [ "$1" = version ] && [ "$2" = -m ]; then
  sed -n '/^#META$/,$p' "$3" 2>/dev/null | tail -n +2
  exit 0
fi
if [ "$1" = version ]; then echo "go version go${GO} linux/\${FAKE_GO_ARCH:-amd64}"; exit 0; fi
if [ "$1" = mod ]; then echo "mod $*" >>"$log"; exit 0; fi
if [ "$1" = build ]; then
  echo "build GOTOOLCHAIN=$GOTOOLCHAIN CGO_ENABLED=$CGO_ENABLED GOFLAGS=$GOFLAGS GOPATH=$GOPATH GOCACHE=$GOCACHE" >>"$log"
  # A failing build: leave a downloaded-module cache behind, as go mod download / go build would, then exit nonzero.
  if [ -n "$FAKE_GO_FAIL_BUILD" ]; then mkdir -p "$GOPATH/mod" "$GOCACHE"; touch "$GOPATH/mod/partial" "$GOCACHE/obj"; exit 1; fi
  out=""
  while [ $# -gt 0 ]; do [ "$1" = -o ] && { out="$2"; shift 2; continue; }; shift; done
  [ -n "$out" ] || exit 1
  cat "$FAKE_GO_BINARY" >"$out"
  chmod 0755 "$out"
  exit 0
fi
exit 1
`;

// A Go archive whose go/bin/go is the fake above, so the block's extraction and version check run for real.
function goArchive(dir: string) {
  const tree = join(dir, "go-tree");
  mkdirSync(join(tree, "go/bin"), { recursive: true });
  writeFileSync(join(tree, "go/bin/go"), FAKE_GO, { mode: 0o755 });
  const archive = join(dir, "go.tgz");
  const r = spawnSync("tar", ["-czf", archive, "-C", tree, "go"]);
  assert.equal(r.status, 0, `tar: ${r.stderr}`);
  return archive;
}

interface Run { status: number | null; stderr: string; dir: string; curl: string; goLog: string; chown: string }

// Runs the block with $arch, a pins copy, a stub curl serving `archive`, and a fake go on PATH. `digest` overrides the pin for
// this arch (the bad-checksum case); `installed` seeds an existing binary with that embedded metadata.
function run(arch: string, opts: { archive?: string; digest?: string; installed?: string; stamp?: string; failBuild?: boolean; goOnPath?: boolean; leftoverGo?: boolean; leftoverCache?: boolean; leftoverBuild?: boolean; holdBuildLock?: boolean } = {}): Run {
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const gl = join(dir, "gitleaks");
  mkdirSync(gl);
  const p = JSON.parse(JSON.stringify(pins));
  // The stub archive's own digest stands in for the real one; the bad-checksum case overrides it with a wrong value.
  if (opts.archive && opts.digest === undefined) p.go.sha256[arch] = sha256(opts.archive);
  if (opts.digest !== undefined) p.go.sha256[arch] = opts.digest;
  const pinsCopy = join(dir, "pins.json");
  writeFileSync(pinsCopy, JSON.stringify(p));
  if (opts.installed !== undefined) writeFileSync(join(gl, "gitleaks"), gitleaksStub("8.30.1", opts.installed), { mode: 0o755 });
  if (opts.stamp !== undefined) writeFileSync(join(gl, ".recipe"), opts.stamp);
  // What the previous setup kept: the GOROOT source tree (with the go.mod files the scanner inventories) and the module cache.
  if (opts.leftoverGo) {
    mkdirSync(join(gl, "go/bin"), { recursive: true });
    mkdirSync(join(gl, "go/src"), { recursive: true });
    writeFileSync(join(gl, "go/src/go.mod"), "module std\n\nrequire golang.org/x/crypto v0.46.1-0.20251210140736-7dacc380ba00\n");
    writeFileSync(join(gl, "go/bin/go"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  }
  if (opts.leftoverCache) mkdirSync(join(gl, "cache/build"), { recursive: true });
  // What a host that rebooted mid-build leaves: the EXIT trap never ran, so the temp dir and its toolchain stay.
  if (opts.leftoverBuild) {
    mkdirSync(join(gl, ".build.Ab12Cd/go/src"), { recursive: true });
    writeFileSync(join(gl, ".build.Ab12Cd/go/src/go.mod"), "module std\n");
  }
  // A build a concurrent run is still making: its shell holds flock on the dir's .lock for the whole block.
  if (opts.holdBuildLock) {
    mkdirSync(join(gl, ".build.Live01/go/src"), { recursive: true });
    writeFileSync(join(gl, ".build.Live01/go/src/go.mod"), "module std\n");
  }

  // The built binary the fake go copies: metadata embedded, as a real build carries it.
  const built = join(dir, "fake-gitleaks");
  writeFileSync(built, gitleaksStub("8.30.1", COMPLIANT_META), { mode: 0o755 });

  const curlLog = join(dir, "curl.log");
  writeFileSync(join(bin, "curl"), `#!/bin/bash
while [ $# -gt 0 ]; do case "$1" in
  -*o) out="$2"; shift 2;;
  http*) url="$1"; shift;;
  *) shift;;
esac; done
echo "$url" >>'${curlLog}'
[ -n "$out" ] && cp '${opts.archive ?? "/nonexistent"}' "$out" 2>/dev/null
exit 0
`, { mode: 0o755 });
  const chownLog = join(dir, "chown.log");
  writeFileSync(join(bin, "chown"), `#!/bin/bash\necho "$*" >>'${chownLog}'\n`, { mode: 0o755 });
  // The fake Go sits on PATH only when a test asks: a skip must work with no Go on disk at all.
  if (opts.goOnPath) writeFileSync(join(bin, "go"), FAKE_GO, { mode: 0o755 });
  const goLog = join(dir, "go.log");

  const script = `set -euo pipefail
die() { echo "setup: $*" >&2; exit 2; }
pins='${pinsCopy}'
arch='${arch}'
keytmp='${join(dir, "keys")}'
src='${join(repo, "ops/vm")}'
AIDENHQ_GITLEAKS_DIR='${gl}'
${block}
`;
  // With holdBuildLock a concurrent run holds the block's lock first, so this run waits on it: `timeout` ends it (a run that
  // would wait 30 minutes is not what a test spends its time on), and the assertions read what the waiting run did not do.
  const holder = opts.holdBuildLock
    ? `mkfifo '${dir}/hold.fifo'\n( exec 7>>'${gl}.build.lock'; flock 7; : >'${dir}/held'; read -t 20 -r _ <'${dir}/hold.fifo' ) >/dev/null 2>&1 &\nfor i in $(seq 2000); do [ -f '${dir}/held' ] && break; done\n`
    : "";
  const cmd = opts.holdBuildLock ? "timeout" : "bash";
  const args = opts.holdBuildLock ? ["3", "bash", "-c", holder + script] : ["-c", holder + script];
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_GO_LOG: goLog,
      FAKE_GO_BINARY: built,
      FAKE_GO_ARCH: arch,
      ...(opts.failBuild ? { FAKE_GO_FAIL_BUILD: "1" } : {}),
    },
  });
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
  return { status: r.status, stderr: r.stderr, dir, curl: read(curlLog), goLog: read(goLog), chown: read(chownLog) };
}

test("a clean install builds gitleaks from source and installs a 0755 binary", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-arch-"));
  const r = run("amd64", { archive: goArchive(dir) });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  const installed = join(r.dir, "gitleaks/gitleaks");
  assert.ok(existsSync(installed), "the binary is installed");
  assert.match(readFileSync(installed, "utf8"), /#META\n\/gitleaks: go1\.26\.11/, "the built binary is the installed one");
  assert.match(r.curl, /^https:\/\/go\.dev\/dl\/go1\.26\.11\.linux-amd64\.tar\.gz$/m, "the pinned go.dev archive for amd64");
  assert.match(r.goLog, /build GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPATH=.*\/gitleaks\/\.build\.[^/]+\/cache GOCACHE=.*\/gitleaks\/\.build\.[^/]+\/cache\/build/);
  assert.match(r.goLog, /^mod mod download all$/m, "the recipe's go.sum is fetched through the module cache");
  assert.ok(!existsSync(join(r.dir, "gitleaks/go")), "the Go toolchain is not kept under the install dir");
  assert.match(r.chown, /gitleaks\/gitleaks$/m, "the binary is chowned to root");
  assert.ok(!existsSync(join(r.dir, "gitleaks/cache")), "GOPATH/GOCACHE are removed after the build");
  assert.ok(!existsSync(join(r.dir, "gitleaks/.build")), "no temp build dir (nor its toolchain) is left behind");
  assert.equal(readFileSync(join(r.dir, "gitleaks/.recipe"), "utf8").trim(), stamp(readFileSync(installed)), "the stamp is the binary's sha256, toolchain and recipe");
});

test("a failed build leaves no Go cache under the install dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-arch-"));
  const r = run("amd64", { archive: goArchive(dir), failBuild: true });
  assert.notEqual(r.status, 0, "a failed build fails the run");
  assert.match(r.stderr, /the gitleaks 8\.30\.1 build failed/);
  assert.ok(!existsSync(join(r.dir, "gitleaks/gitleaks")), "nothing is installed from a failed build");
  assert.ok(!existsSync(join(r.dir, "gitleaks/cache")), "the module cache is not left under /opt");
  assert.ok(!existsSync(join(r.dir, "gitleaks/.build")), "the temp build dir (and the cache inside it) is removed on failure");
  assert.ok(!existsSync(join(r.dir, "gitleaks/go")), "the toolchain is removed after a failed build too");
});

test("the v8.30.1 release binary (same version, old deps) is rebuilt", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-arch-"));
  const r = run("amd64", { archive: goArchive(dir), installed: RELEASE_META });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  assert.match(r.curl, /go1\.26\.11\.linux-amd64\.tar\.gz/, "the release binary is not up to date: it downloads Go and rebuilds");
  const meta = readFileSync(join(r.dir, "gitleaks/gitleaks"), "utf8");
  assert.match(meta, /\/gitleaks: go1\.26\.11/);
  assert.match(meta, /klauspost\/compress\tv1\.20\.4/);
});

test("a compliant 8.30.1 binary with a matching stamp is skipped with no go on PATH", () => {
  const binary = gitleaksStub("8.30.1", COMPLIANT_META);
  const r = run("amd64", { installed: COMPLIANT_META, stamp: stamp(binary) });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  assert.equal(r.curl, "", "nothing is downloaded");
  assert.equal(r.goLog, "", "nothing is built");
  assert.ok(!existsSync(join(r.dir, "gitleaks/go")), "no toolchain appears under the install dir");
});

test("a pre-existing go/ tree is removed, even when the install is otherwise up to date", () => {
  const binary = gitleaksStub("8.30.1", COMPLIANT_META);
  const r = run("amd64", { installed: COMPLIANT_META, stamp: stamp(binary), leftoverGo: true, leftoverCache: true });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  assert.equal(r.curl, "", "the converged install is not rebuilt");
  assert.ok(!existsSync(join(r.dir, "gitleaks/go")), "the previous version's GOROOT is removed");
  assert.ok(!existsSync(join(r.dir, "gitleaks/cache")), "the previous version's cache is removed");
});

test("an abandoned temp build dir from an interrupted run is removed", () => {
  // A host that reboots mid-build never runs the EXIT trap: the next setup removes the stale tree, converged or not.
  const binary = gitleaksStub("8.30.1", COMPLIANT_META);
  const r = run("amd64", { installed: COMPLIANT_META, stamp: stamp(binary), leftoverBuild: true });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  assert.equal(r.curl, "", "the converged install is not rebuilt");
  assert.deepEqual(readdirSync(join(r.dir, "gitleaks")).filter((f) => f.startsWith(".build")), [], "no temp build dir is left under the install dir");
});

test("a temp build dir a concurrent run holds is left alone", () => {
  // A second setup run waits on the block's lock and then finds the install converged: it never pulls a build dir out from
  // under a live build, and the converged install is not rebuilt.
  const binary = gitleaksStub("8.30.1", COMPLIANT_META);
  const r = run("amd64", { installed: COMPLIANT_META, stamp: stamp(binary), holdBuildLock: true });
  assert.notEqual(r.status, 0, "the run waits on the holder instead of sweeping and finishing");
  assert.ok(existsSync(join(r.dir, "gitleaks/.build.Live01/go/src/go.mod")), "the locked build dir is not swept");
  assert.equal(r.curl, "", "the converged install is not rebuilt");
});

test("a changed binary rebuilds even when the stamp's recipe still matches", () => {
  // The stamp holds the built binary's sha256: a binary replaced in place (or one whose stamp never described it) is not
  // trusted, even though its own metadata would still clear the floors.
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-arch-"));
  const r = run("amd64", { archive: goArchive(dir), installed: COMPLIANT_META, stamp: stamp("a different binary") });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  assert.match(r.curl, /go1\.26\.11\.linux-amd64\.tar\.gz/, "a binary that is not the stamped one rebuilds");
});

test("a recipe change rebuilds even when the old binary still clears the floors", () => {
  // A dependency bump inside the floors (say compress 1.20.5 for a new advisory) keeps the old binary compliant; the stamp
  // of the recipe it was built from is what re-triggers the build.
  const r = run("amd64", { archive: goArchive(mkdtempSync(join(tmpdir(), "vm-gitleaks-arch-"))), installed: COMPLIANT_META, stamp: `${"0".repeat(64)} go${GO} ${"0".repeat(64)}` });
  assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
  assert.match(r.curl, /go1\.26\.11\.linux-amd64\.tar\.gz/, "a stale recipe stamp rebuilds");
  const got = existsSync(join(r.dir, "gitleaks/.recipe")) ? readFileSync(join(r.dir, "gitleaks/.recipe"), "utf8") : "<missing>";
  assert.equal(got.trim(), stamp(readFileSync(join(r.dir, "gitleaks/gitleaks"))), `the stamp records the binary just built (got ${JSON.stringify(got)})`);
});

test("missing or unreadable go version -m metadata rebuilds", () => {
  for (const installed of [undefined, ""]) {
    const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-arch-"));
    const r = run("amd64", { archive: goArchive(dir), installed });
    assert.equal(r.status, 0, `the block ran: ${r.stderr}`);
    assert.match(r.curl, /go1\.26\.11\.linux-amd64\.tar\.gz/, "no readable metadata is not up to date");
  }
});

test("a bad archive checksum fails the run before extraction", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-bad-"));
  const archive = goArchive(dir);
  const r = run("amd64", { archive, digest: "0".repeat(64) });
  assert.notEqual(r.status, 0, "a digest mismatch fails the run");
  assert.match(r.stderr, /does not match its pinned sha256/);
  assert.ok(!existsSync(join(r.dir, "gitleaks/gitleaks")), "nothing is installed from a bad archive");
  assert.ok(!existsSync(join(r.dir, "gitleaks/go")), "the bad archive is not extracted");
});

test("amd64 and arm64 select their own digest and URL", () => {
  const last = block.indexOf('[ -n "$go_sum" ]');
  const head = block.slice(0, block.indexOf("\n", last) + 1);
  for (const arch of ["amd64", "arm64"]) {
    const out = spawnSync("bash", ["-c", `set -euo pipefail\narch='${arch}'\npins='${join(repo, "ops/vm/pins.json")}'\n${head}printf '%s\\n%s\\n' "$go_url" "$go_sum"\n`], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    const [url, sum] = out.stdout.trim().split("\n");
    assert.equal(url, `https://go.dev/dl/go${GO}.linux-${arch}.tar.gz`);
    assert.equal(sum, pins.go.sha256[arch]);
  }
});

test("the version floor handles pre-release suffixes and each component", () => {
  const fns = block.slice(block.indexOf("gl_at_least() {"), block.indexOf("# Whether a binary is a compliant"));
  const atLeast = (have: string, want: string) =>
    spawnSync("bash", ["-c", `set -euo pipefail\n${fns}\ngl_at_least '${have}' '${want}'`]).status === 0;
  assert.equal(atLeast("v1.1.2-pre", "1.2.7"), false, "a pre-release is below its release");
  assert.equal(atLeast("1.3.0", "1.2.7"), true);
  assert.equal(atLeast("1.20.4", "1.20.2"), true, "1.20.4 is not lexically below 1.20.2");
  assert.equal(atLeast("1.26.11", "1.26.9"), true);
  assert.equal(atLeast("1.24.11", "1.26.9"), false);
  assert.equal(atLeast("0.44.0", "0.41.0"), true);
  assert.equal(atLeast("0.35.0", "0.56.0"), false);
});

test("setup.sh no longer downloads the gitleaks release tarball", () => {
  assert.doesNotMatch(setup, /gitleaks\/releases\/download/);
  assert.doesNotMatch(setup, /gitleaks_8\.30\.1_linux/);
});

test("host-setup-hash.sh changes when the shared gitleaks recipe changes", () => {
  // A checkout of the hash script's inputs; the hash runs there, and changing go.mod or go.sum alone must move it.
  const dir = mkdtempSync(join(tmpdir(), "vm-gitleaks-hash-"));
  const files = [
    "ops/vm/host-setup-hash.sh", "ops/vm/setup.sh", "ops/vm/host-setup-run.sh", "ops/lib/kernel-exports.sh",
    "ops/vm/pins.json", "ops/vm/computer-net.sh",
    "ops/vm/canary-net.sh", "ops/vm/public-fw.sh", "ops/vm/ufw-rules.sh", "ops/vm/kernel-updates.sh",
    "ops/units/aidenhq-kernel-updates.service", "ops/units/aidenhq-kernel-updates.timer", "services/computer/image/gitleaks/go.mod",
    "services/computer/image/gitleaks/go.sum", "ops/units/aidenhq-thp.service", "ops/units/aidenhq-computer-net.service",
    "ops/units/aidenhq-ci-net.service", "ops/units/aidenhq-canary-net.service", "ops/units/aidenhq-apps-tools-net.service", "ops/units/aidenhq-public-fw.service",
    "ops/units/aidenhq-public-fw-reload.service", "ops/units/aidenhq-public-fw.path", "ops/units/aidenhq-host-setup.service",
    "ops/units/aidenhq-host-setup.path",
  ];
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), readFileSync(join(repo, f)));
  }
  const h = () => spawnSync("bash", [join(dir, "ops/vm/host-setup-hash.sh"), "mudit", "tailscale", "0", "0"], { cwd: dir, encoding: "utf8" });
  // The fixture names every input the hash reads: a file it leaves out makes the script exit non-zero, never just hash less.
  const beforeRun = h();
  assert.equal(beforeRun.status, 0, beforeRun.stderr);
  const before = beforeRun.stdout.trim();
  assert.match(before, /^[0-9a-f]{64}$/);
  for (const f of ["services/computer/image/gitleaks/go.mod", "services/computer/image/gitleaks/go.sum"]) {
    writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8") + "\n# changed\n");
    const changed = h();
    assert.equal(changed.status, 0, changed.stderr);
    assert.notEqual(changed.stdout.trim(), before, `changing ${f} changes the hash`);
    writeFileSync(join(dir, f), readFileSync(join(repo, f)));
  }
  const restored = h();
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(restored.stdout.trim(), before, "restored inputs hash alike");
});

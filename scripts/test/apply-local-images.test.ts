// The apply's instance images (ops/apply-config-work.sh localImages, ops/prune-computer-images.sh): validate builds them
// before compose pulls anything, a failed build refuses the generation with its reason, and the sweep keeps the images of
// this generation and the last good one before it. Fakes for `node` and `docker` on PATH record every call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const exe = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); chmodSync(file, 0o755); };
const plan = (...tags: string[]) => JSON.stringify({ builder: "b", builds: tags.map((tag) => ({ tag })) });

function runValidate({ fail }: { fail: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "apply-local-")), bin = join(dir, "bin"), calls = join(dir, "calls"), inst = join(dir, "inst");
  mkdirSync(inst);
  execFileSync("git", ["-C", inst, "init", "-q"]);
  execFileSync("git", ["-C", inst, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "i"]);
  exe(join(dir, "kernel/src/local-images.ts"), "");
  mkdirSync(join(dir, "config.next"));
  writeFileSync(join(dir, "config.next/local-builds.json"), plan("aidenhq-local/echo-svc:0123456789abcdef"));
  exe(join(bin, "node"), `#!/usr/bin/env bash\necho "node $*" >> ${calls}\n[ "$1" = kernel/src/local-images.ts ] || exit 0\n[ -z "${fail ? "x" : ""}" ] && exit 0\necho "local image: echo-svc: the build failed: #7 RUN make" >&2\necho "E: make: no rule" >&2\nexit 1\n`);
  exe(join(bin, "docker"), `#!/usr/bin/env bash\necho "docker $*" >> ${calls}\n`);
  const work = join(repo, "ops/apply-config-work.sh");
  const fns = ["validateChecks", "localImages", "composeFiles", "stagedComposeFiles"].map((f) => `/^${f}() {/,/^}/p`).join(";");
  const r = spawnSync("bash", ["-c", `source <(sed -n '${fns}' ${work}); lap() { :; }; buildImages() { docker compose build; }; GEN_DIR=${dir}/gen inst=${inst} why=""; validateChecks; echo "rc=$? why=$why"`], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPOSE_FILE: "compose.yaml:compose.modules.yaml" } });
  return { out: r.stdout, calls: readFileSync(calls, "utf8").trim().split("\n"), head: execFileSync("git", ["-C", inst, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() };
}

test("validate builds the instance images from the instance commit before any pull, and a failed build refuses with its reason", () => {
  const ok = runValidate({ fail: false });
  assert.match(ok.out, /rc=0 why=$/m);
  const build = ok.calls.indexOf(ok.calls.find((c) => c.startsWith("node kernel/src/local-images.ts"))!);
  assert.match(ok.calls[build]!, new RegExp(`^node kernel/src/local-images\\.ts ensure config\\.next/local-builds\\.json \\S+/inst ${ok.head}$`));
  assert.ok(build >= 0 && build < ok.calls.findIndex((c) => /^docker compose pull/.test(c)), ok.calls.join("\n"));
  const bad = runValidate({ fail: true });
  assert.match(bad.out, /^rc=1 why=a local module's image failed to build: local image: echo-svc: the build failed: #7 RUN make \| E: make: no rule$/m);
  assert.ok(!bad.calls.some((c) => /compose (pull|build)/.test(c)), bad.calls.join("\n"));
});

// The legacy apply's pull (validateChecks): each attempt is a whole compose pull, retried on a transient reset, and the last
// attempt's own output is what the refusal names. `sleep` is a no-op on PATH so the backoff costs the test nothing.
function runPull({ failTimes }: { failTimes: number }) {
  const dir = mkdtempSync(join(tmpdir(), "apply-pull-")), bin = join(dir, "bin"), calls = join(dir, "calls"), count = join(dir, "pulls"), inst = join(dir, "inst");
  mkdirSync(inst);
  execFileSync("git", ["-C", inst, "init", "-q"]);
  execFileSync("git", ["-C", inst, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "i"]);
  exe(join(bin, "node"), `#!/usr/bin/env bash\necho "node $*" >> ${calls}\n`);
  exe(join(bin, "sleep"), `#!/usr/bin/env bash\nexit 0\n`);
  exe(join(bin, "docker"), `#!/usr/bin/env bash
echo "docker $*" >> ${calls}
case "$*" in
  *"compose pull"*)
    n=$(( $(cat ${count} 2>/dev/null || echo 0) + 1 )); echo "$n" > ${count}
    echo "Pulling fs layer"
    if [ "$n" -le ${failTimes} ]; then
      echo "failed to copy: read tcp [::1]:51398->[2606:50c0:8001::154]:443: read: connection reset by peer" >&2
      exit 1
    fi ;;
esac
exit 0
`);
  const work = join(repo, "ops/apply-config-work.sh");
  const fns = ["validateChecks", "localImages", "composeFiles", "stagedComposeFiles"].map((f) => `/^${f}() {/,/^}/p`).join(";");
  const r = spawnSync("bash", ["-c", `source <(sed -n '${fns}' ${work}); lap() { :; }; buildImages() { docker compose build; }; GEN_DIR=${dir}/gen inst=${inst} why=""; validateChecks; echo "rc=$? why=$why"`], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPOSE_FILE: "compose.yaml:compose.modules.yaml" } });
  return { out: r.stdout, pulls: Number(readFileSync(count, "utf8")) };
}

test("a pull that resets once is retried and the generation goes on, and one that resets every attempt refuses with the reset text", () => {
  const once = runPull({ failTimes: 1 });
  assert.match(once.out, /^rc=0 why=$/m);
  assert.equal(once.pulls, 2);
  const all = runPull({ failTimes: 3 });
  assert.match(all.out, /^rc=1 why=a release image failed to pull: failed to copy: read tcp .*connection reset by peer$/m);
  assert.equal(all.pulls, 3);
});

test("the sweep keeps this generation's and the last good generation's instance images, and removes the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "prune-local-")), bin = join(dir, "bin"), rm = join(dir, "removed"), records = join(dir, "local-builds");
  mkdirSync(join(dir, "ops")); copyFileSync(join(repo, "ops/prune-computer-images.sh"), join(dir, "ops/prune-computer-images.sh"));
  mkdirSync(join(dir, "config")); mkdirSync(records);
  writeFileSync(join(dir, "config/computers.json"), JSON.stringify({ image: "aidenhq/computer:1" }));
  writeFileSync(join(dir, "config/local-builds.json"), plan("aidenhq-local/echo-svc:current"));
  writeFileSync(join(records, "9.json"), plan("aidenhq-local/echo-svc:older"));
  writeFileSync(join(records, "10.json"), plan("aidenhq-local/echo-svc:lastgood"));
  writeFileSync(join(records, "11.json"), plan("aidenhq-local/echo-svc:current"));
  // Each tag's image ID is its last word; the orphan is a local image no generation names any more.
  exe(join(bin, "docker"), `#!/usr/bin/env bash
case "$1 $2" in
  "image inspect") t="\${@: -1}"; echo "id-\${t##*[:/]}" ;;
  "image ls") printf 'id-1\\nid-current\\nid-lastgood\\nid-older\\nid-orphan\\n' ;;
  "image rm") echo "\${@: -1}" >> ${rm} ;;
esac
`);
  const r = spawnSync("bash", [join(dir, "ops/prune-computer-images.sh"), records], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([...new Set(readFileSync(rm, "utf8").trim().split("\n"))].sort(), ["id-older", "id-orphan"]);
});

// The apply as one generation: validate before anything restarts, snapshot the touched modules' data,
// health after the switch, one auto-revert to the last known good with that data put back, the failed pair held off until
// main moves, and ops/rollback.sh restoring the data an older generation needs. Each test builds a product and an instance repo
// (local bare origins) whose product carries the real apply scripts and fakes for everything they call: compile, the
// health check, compose, the units. `docker` (its `run` executes the container's command on the host, volumes mapped),
// `systemctl`, `systemd-run`, `curl`, `df` and `bun` are fakes on PATH, HOME and the
// generations' state dir are temporary, so nothing here reaches a real host. Linux only, like the apply lock it runs under
// (/proc, flock, stat -c): CI's runners.
import assert from "node:assert/strict";
import { describe, it as bunTest } from "bun:test";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NODE_DIR } from "./node-dir.ts";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const NOT_LINUX = process.platform !== "linux" && "needs flock(1), absent on macOS";
// CI runs this file as several suites on separate runners (TEST_SHARD=k/n), each test in exactly one: dealt out in file order
// back and forth (1..n, then n..1), which spreads the slow tests more evenly than every n-th.
const [SHARD, SHARDS] = (process.env.TEST_SHARD ?? "1/1").split("/").map(Number);
let declared = 0;
const test = ((name, ...rest) => {
  const i = declared++, k = Math.floor(i / SHARDS) % 2 ? SHARDS - 1 - (i % SHARDS) : i % SHARDS;
  return k === SHARD - 1 ? bunTest(name, ...rest) : undefined;
}) as typeof bunTest;

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const REAL = ["ops/apply-config.sh", "ops/apply-config-work.sh", "ops/host-metrics.sh", "ops/lib/apply-lock.sh", "ops/lib/bun.sh", "ops/lib/generations.sh", "ops/lib/progress.sh", "ops/prune-docker.sh", "ops/rollback.sh", "scripts/compiler/data-version.ts", "scripts/imports.ts"];

const exe = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); chmodSync(file, 0o755); };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();

// The product's fakes. compile writes what the instance and the product's VERSION say (staged or not) and fails on
// `broken: true`; the health check fails the kernel line while the applied product has BAD_HEALTH and the test set `break`.
// Module acme has a data dir at the product's DATA_VERSION (0 without one): compile keeps its marker as the real one does,
// and at 1 its data migrates (a line added).
const FAKES = {
  "scripts/compile.ts": `import fs from "node:fs";
import { checkDataVersion } from "../scripts/compiler/data-version.ts";
const stage = process.argv.includes("--stage") || process.env.AIDENHQ_COMPILE_STAGE === "1";
const inst = fs.readFileSync(process.env.AIDENHQ_INSTANCE_DIR + "/instance.yaml", "utf8");
if (/multiline: true/.test(inst)) {
  // A YAML parse error, as the real compiler's YAML library prints it: the message, the offending source, then a pointer.
  console.error("compile: Nested mappings are not allowed in compact mappings at line 1, column 4:");
  console.error("");
  console.error("a: 1");
  console.error("   ^");
  process.exit(1);
}
if (/broken: true/.test(inst)) { console.error("compile: broken"); process.exit(1); }
// scripts/compile.ts:106-107: settings.exposure must be the mode this host is set up for (.env's AIDENHQ_EXPOSURE, exported
// by the apply, which sources .env before it compiles), so a revert that writes one without the other is refused.
const mode = /^  exposure: *"?([a-z]+)"?/m.exec(inst)?.[1];
if (mode && process.env.AIDENHQ_EXPOSURE && process.env.AIDENHQ_EXPOSURE !== mode) {
  console.error("compile: settings.exposure is " + mode + ", but this host is set up for " + process.env.AIDENHQ_EXPOSURE); process.exit(1);
}
const v = fs.readFileSync("VERSION", "utf8");
const out = stage ? "config.next" : "config";
fs.mkdirSync(out + "/kernel", { recursive: true });
fs.writeFileSync(out + "/paperclip.yaml", inst + v);
fs.writeFileSync(out + "/kernel/connections.json", "{}\\n");
// The kernel's module table: its keys decide what it serves at boot (the GitHub App setup is registered only when the
// github module is one of them), so a module the instance enables is a kernel startup input.
fs.writeFileSync(out + "/kernel/modules.json", JSON.stringify({ modules: Object.fromEntries((inst.match(/^modules: (.*)$/m)?.[1] ?? "").split(",").map((m) => m.trim()).filter(Boolean).map((m) => [m, {}])) }) + "\\n");
fs.writeFileSync(out + "/modules.json", JSON.stringify({ modules: /^modules: (.*)$/m.exec(inst)?.[1] ?? "" }) + "\\n");
fs.writeFileSync(stage ? "compose.modules.next.yaml" : "compose.modules.yaml",
  "services:\\n" + (inst.includes("monitoring") ? "  monitoring-node-exporter:\\n    image: x\\n" : "")
    + (inst.includes("security") ? "  security-scanner:\\n    image: x\\n" : "") + "# " + v);
const dv = fs.existsSync("DATA_VERSION") ? Number(fs.readFileSync("DATA_VERSION", "utf8")) : 0;
fs.writeFileSync(out + "/module-data.json", JSON.stringify({ acme: { data_version: dv } }));
const acme = "data/modules/acme";
if (fs.existsSync(acme)) {
  try { checkDataVersion("acme", dv, acme, !stage); } catch (e) { console.error("compile: " + e.message); process.exit(1); }
  if (!stage && dv === 1 && !fs.readFileSync(acme + "/state/db.txt", "utf8").includes("v1")) fs.appendFileSync(acme + "/state/db.txt", "v1 migrated\\n");
}
if (!stage) fs.appendFileSync(process.env.CALLS, "compile\\n");
`,
  "scripts/edge.ts": "",
  "scripts/host-serve.ts": "",
  "scripts/agent-check.ts": "",
  "scripts/paperclip-setup.ts": `import fs from "node:fs"; fs.appendFileSync(process.env.CALLS, "setup\\n");\n`,
  // The kernel loads the compiler at startup (kernel/src/settings-change.ts imports scripts/modules.ts): the closure the
  // apply restarts on is main.ts and what it imports, so a scripts/-only change reaches the running kernel.
  "kernel/src/main.ts": `import "../../scripts/modules.ts";\n`,
  "scripts/modules.ts": `export const marker = "modules 1";\n`,
  // Read by the compiler when it loads (scripts/modules.ts), so the kernel's settings are startup code too, though nothing
  // imports them.
  "kernel/settings.json": `{"settings": {}}\n`,
  // The real one imports the kernel's packages: only an installed kernel/node_modules (bun's fake below) lets it run.
  "kernel/src/apply.ts": `import "kernel-dep";
import { readFileSync } from "node:fs";
if (process.argv[2] === "product-pin") process.stdout.write(/^product:\\s*([0-9a-f]{40})\\s*$/m.exec(readFileSync(process.argv[3], "utf8"))?.[1] ?? "");
if (process.argv[2] === "product-fork") process.stdout.write(/^product_fork: (\\S+ [0-9a-f]{40})$/m.exec(readFileSync(process.argv[3], "utf8"))?.[1] ?? "");
// The real setting command parses YAML with the kernel's parser; this stub reads the fixture's settings: block at any
// indent (the four-space test pins that), a plain or quoted value, and a trailing comment. String.fromCharCode(10)
// keeps a newline out of the emitted script's own string literals.
if (process.argv[2] === "setting") {
  const line = readFileSync(process.argv[3], "utf8").split(String.fromCharCode(10)).find((l) => new RegExp("^[ \\t]*" + process.argv[4] + ":").test(l)) ?? "";
  let v = line.slice(line.indexOf(":") + 1).trim().split(" #")[0].trim();
  v = v.replace(/^['"]/, "").replace(/['"]$/, "");
  process.stdout.write(v);
}
`,
};
const SCRIPTS = {
  "scripts/healthcheck.sh": `#!/usr/bin/env bash
echo "AidenHQ health"
echo "  ok    paperclip http (127.0.0.1:3100)"
[ -f "$CTRL/flaky" ] && echo "  FAIL  flaky probe  red before the apply too"
# What scripts/healthcheck.sh says when the unit's ExecStart names another checkout (scripts/test/healthcheck.test.ts).
[ -f "$CTRL/mismatch" ] && echo "  FAIL  host metrics timer runs the applied checkout  the unit runs /old/ops/host-metrics.sh, not $PWD/ops/host-metrics.sh"
# ctrl/new-module-stuck: a module service this apply starts (no baseline line) is never healthy; ctrl/new-module-ok: it
# turns healthy on the second probe, the way a container takes a moment to start.
# Only after the switch: before it the module's service is not in the model at all, so the baseline has no line for it.
if [ -f "$CTRL/new-module-stuck" ] && [ -f "$CTRL/switched" ]; then echo "  FAIL  module service server-manager/ssh  running starting"; fi
if [ -f "$CTRL/new-module-ok" ] && [ -f "$CTRL/switched" ]; then
  n="$(cat "$CTRL/new-module-probes" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$CTRL/new-module-probes"
  [ "$n" -ge 1 ] && echo "  ok    module service server-manager/ssh" || echo "  FAIL  module service server-manager/ssh  running starting"
fi
# ctrl/prefix: the baseline has \`monitoring/grafana-mcp\`; the apply starts \`monitoring/grafana\`, absent after the switch.
# A baseline line names one service of one module, and neither a prefix of its name nor another module's service excuses a
# failure (WOR-14006 review).
if [ -f "$CTRL/prefix" ]; then
  if [ -f "$CTRL/switched" ]; then echo "  FAIL  module service monitoring/grafana  no container"; else echo "  ok    module service monitoring/grafana-mcp"; fi
fi
echo "  skip  ops-mcp (meetings module not installed)"
# What is applied decides (data/applied-product), as on a host the running services do, never the checkout alone.
if [ -f "$CTRL/break" ] && git cat-file -e "$(cat data/applied-product 2>/dev/null || echo none)":BAD_HEALTH 2>/dev/null; then
  echo "  FAIL  kernel (10.231.0.1:3130)  down"
  # Arms the auto-revert's switch to fail after this health check: between the failed generation's switch and its revert.
  [ -f "$CTRL/arm-badrevert" ] && touch "$CTRL/badrevert"
  exit 1
fi
echo "  ok    kernel (10.231.0.1:3130)"
`,
  // With ctrl/block the step waits (blocked) until ctrl/release, then lets later applies through: an apply to kill mid-compose.
  "ops/compose-recreate.sh": `#!/usr/bin/env bash
touch "$CTRL/switched"
echo "recreate dumped=$AIDENHQ_WAREHOUSE_DUMPED" >> "$CALLS"
# ctrl/fail-compose-once: this generation's switch fails at compose, and the next (the auto-revert's) does not.
[ -f "$CTRL/fail-compose-once" ] && { rm -f "$CTRL/fail-compose-once"; echo "compose: recreate failed"; exit 1; }
[ -f "$CTRL/badrevert" ] && { echo "compose: recreate failed in the revert"; exit 1; }
if [ -f "$CTRL/block" ]; then touch "$CTRL/blocked"; while [ ! -f "$CTRL/release" ]; do sleep 0.1; done; rm -f "$CTRL/block"; fi
echo "compose: recreated what moved"
`,
  // The warehouse dump, beside validate: it ends only once validate's pull has run, so a dump that blocked validate would hang
  // the apply (bounded), and ctrl/fail-dump fails it.
  "ops/warehouse-dump.sh": `#!/usr/bin/env bash
[ "$1" = publish ] && { echo "dump published" >> "$CALLS"; exit 0; }
touch "$CTRL/dump-started"
for _ in $(seq 100); do grep -q "compose pull" "$CALLS" && break; sleep 0.1; done
[ -f "$CTRL/fail-dump" ] && { echo "dump failed" >> "$CALLS"; exit 3; }
echo "dump taken" >> "$CALLS"
`,
  "ops/paperclip-pg-tune.sh": "#!/usr/bin/env bash\n", // exit 0: nothing changed, no Paperclip restart
  "ops/computer-images.sh": "#!/usr/bin/env bash\n",
  "ops/ci-runner-units.sh": "#!/usr/bin/env bash\n",
};
const BINS = {
  // With ctrl/badrestore a module data restore (genRestore's container) fails.
  // `system df` reports one row (Images) whose size drops by ctrl/df-reclaim-bytes after each builder prune, so the
  // before/after read the reclaim records on the generation can be exercised; every other call is the no-op above.
  docker: `#!/usr/bin/env bash\nprintf 'docker %s\\n' "$*" >> "$CALLS"\ncase "$*" in *"compose pull"*) if [ -f "$CTRL/expect-dump" ]; then for _ in $(seq 100); do [ -f "$CTRL/dump-started" ] && { echo "pull saw the dump running" >> "$CALLS"; break; }; sleep 0.1; done; fi ;; esac\ncase "$*" in run*.restore-*) [ -f "$CTRL/badrestore" ] && exit 1 ;; esac\n[ "$1" = run ] && exec node "$(dirname "$0")/docker-run.mjs" "\${@:2}"\nif [ "$1" = system ] && [ "$2" = df ]; then\n  [ -f "$CTRL/df-fail" ] && exit 1\n  # Each builder prune drops the reported size by ctrl/df-reclaim-bytes, so a reclaim's before/after reads differ by what\n  # its prunes freed however many times either side reads it. No step set (the default): the size never moves, so a reclaim\n  # records 0.\n  n=$(cat "$CTRL/df-prunes" 2>/dev/null || echo 0)\n  step=$(cat "$CTRL/df-reclaim-bytes" 2>/dev/null || echo 0)\n  bytes=$(( 10000000000 - n * step ))\n  printf '{"Type":"Images","TotalCount":"3","Active":"1","Size":"%sGB","Reclaimable":"0B"}\\n' "$(awk -v b="$bytes" 'BEGIN{printf "%.1f", b / 1000000000}')"\n  exit 0\nfi\ncase "$*" in "builder prune"*) echo $(( $(cat "$CTRL/df-prunes" 2>/dev/null || echo 0) + 1 )) > "$CTRL/df-prunes" ;; esac\ncase "$*" in "compose build") [ -f "$CTRL/badbuild" ] && exit 1 ;; *"config --format json"*) grep -q badcompose compose.modules.next.yaml && exit 1; printf '{"services":{"svc":{"image":"svc:local","build":{"context":"%s/svc","dockerfile":"Dockerfile"}}}}\\n' "$PWD" ;; esac\nexit 0\n`,
  // docker run [--rm] [-i] [--network x] [-v host:ctr[:ro]]... [-e K=V]... image cmd...: cmd on the host, container paths mapped.
  "docker-run.mjs": `import { spawnSync } from "node:child_process";
const a = process.argv.slice(2), vols = [], env = {};
let i = 0;
for (; i < a.length; i++) {
  if (a[i] === "--rm" || a[i] === "-i") continue;
  if (a[i] === "--network") i++;
  else if (a[i] === "-v") { const [h, c] = a[++i].split(":"); vols.push([c, h]); }
  else if (a[i] === "-e") { const [k, ...v] = a[++i].split("="); env[k] = v.join("="); }
  else break;
}
const map = (s) => vols.sort((x, y) => y[0].length - x[0].length).reduce((t, [c, h]) => t.replace(new RegExp("(^|[\\\\s\\"'=])" + c + "(?=/|$|[\\\\s\\"'])", "g"), "$1" + h), s);
const [cmd, ...rest] = a.slice(i + 1);
process.exit(spawnSync(cmd, rest.map(map), { stdio: "inherit", env: { ...process.env, ...env } }).status ?? 1);
`,
  df: `#!/usr/bin/env bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 1 1 999999999 1%% /\\n'\n`,
  // systemd's shape for the runner template: `list-unit-files` lists only the template, whose state is `indirect` (the
  // preset column says `enabled`, which is not the state), so even `--state=enabled` leaves it out; an enabled instance is
  // an install link in a target's .wants dir (the tests write it) and only `is-enabled` names it. ctrl/runners lists the
  // instance names is-enabled reports enabled; ctrl/masked the ones it reports masked. `show` is what health() reads on a
  // /healthz timeout; journalctl tails the journal.
  systemctl: `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "$CALLS"\ncase "$*" in\n  *is-enabled*aidenhq-ci-runner@*)\n    for a in "$@"; do unit="$a"; done\n    if [ -f "$CTRL/masked" ] && grep -qxF -- "$unit" "$CTRL/masked"; then echo masked; exit 1; fi\n    if [ -f "$CTRL/masked-runtime" ] && grep -qxF -- "$unit" "$CTRL/masked-runtime"; then echo masked-runtime; exit 1; fi\n    [ -f "$CTRL/runners" ] && grep -qxF -- "$unit" "$CTRL/runners"; exit ;;\n  *is-enabled*aidenhq-apply-recover*) exit 0 ;;\n  *is-enabled*) exit 1 ;;\n  *is-active*aidenhq-kernel*)\n    [ -f "$CTRL/kernel-inactive" ] && exit 3\n    exit 0 ;;\n  *daemon-reload*)\n    [ -f "$CTRL/runner-reload-fails" ] && grep -q ExecStartPre "$HOME/.config/systemd/user/aidenhq-ci-runner@.service" 2>/dev/null && { echo "Failed to reload daemon: Access denied" >&2; exit 1; }\n    [ -f "$CTRL/runner-reload-fails-desc" ] && grep -qF -- "$(cat "$CTRL/runner-reload-fails-desc")" "$HOME/.config/systemd/user/aidenhq-ci-runner@.service" 2>/dev/null && { echo "Failed to reload daemon: Access denied" >&2; exit 1; }\n    [ -f "$CTRL/runner-reload-fails-once-desc" ] && grep -qF -- "$(cat "$CTRL/runner-reload-fails-once-desc")" "$HOME/.config/systemd/user/aidenhq-ci-runner@.service" 2>/dev/null && { rm -f "$CTRL/runner-reload-fails-once-desc"; echo "Failed to reload daemon: Access denied" >&2; exit 1; }\n    exit 0 ;;\n  *restart*aidenhq-kernel*)\n    n=$(cat "$CTRL/kernel-invocations" 2>/dev/null || echo 0); echo $((n + 1)) > "$CTRL/kernel-invocations" ;;\n  *show*aidenhq-kernel.service*InvocationID*)\n    # ctrl/bump-invocations: every read is a new invocation, so the ledger's marker never names the running one (a kernel\n    # something else started, as a worker from before the marker leaves it): the revert takes its pending line.\n    if [ -f "$CTRL/bump-invocations" ]; then n=$(($(cat "$CTRL/kernel-invocations" 2>/dev/null || echo 0) + 1)); echo "$n" > "$CTRL/kernel-invocations"; fi\n    echo "InvocationID=$(cat "$CTRL/kernel-invocations" 2>/dev/null || echo 0)" ;;\n  *"show aidenhq-kernel.service"*)\n    [ -f "$CTRL/no-unit-state" ] && { echo "Failed to connect to bus: No medium found" >&2; exit 1; }\n    [ -f "$CTRL/unit-state-exit" ] && exit "$(cat "$CTRL/unit-state-exit")"\n    printf 'ActiveState=activating\\nResult=exit-code\\nNRestarts=2\\n' ;;\n  *"list-unit-files"*aidenhq-ci-runner@*)\n    case "$*" in *--state=enabled*) ;; *) echo "aidenhq-ci-runner@.service indirect enabled" ;; esac\n    exit 0 ;;\n  *list-unit-files*) exit 0 ;; esac\nexit 0\n`,
  // The user unit dir systemd loads, where enablement links live: HOME is the world's temporary home.\n  "systemd-analyze": `#!/usr/bin/env bash\nprintf 'systemd-analyze %s\\n' "$*" >> "$CALLS"\ncase "$*" in *--user*unit-paths*) echo "$HOME/.config/systemd/user" ;; esac\nexit 0\n`,
  // The kernel's journal, oldest first as journalctl prints it. ctrl/big-journal prefixes enough routine startup lines to
  // push the error line past the reason's size limit; ctrl/stuck-journal ignores SIGTERM, so only the apply's own bound ends
  // it (the read's inner `timeout -k` would kill it a second later).
  journalctl: `#!/usr/bin/env bash
printf 'journalctl %s\\n' "$*" >> "$CALLS"
[ -e /proc/self/fd/9 ] && echo "journalctl inherited fd 9" >> "$CALLS" || echo "journalctl holds no fd 9" >> "$CALLS"
[ -f "$CTRL/fail-journal" ] && { echo "Failed to open journal: Permission denied" >&2; exit 1; }
[ -f "$CTRL/stuck-journal" ] && { trap '' TERM; sleep 30; exit 124; }
if [ -f "$CTRL/big-journal" ]; then
  for i in $(seq 1 20); do echo "Nov 22 06:19:0$((i % 10)) acme-host aidenhq-kernel[812]: kernel: routine startup line $i $(printf 'x%.0s' $(seq 1 40))"; done
fi
printf 'Nov 22 06:19:31 acme-host aidenhq-kernel[812]: kernel: binding 10.231.0.1:3130\\nNov 22 06:19:41 acme-host aidenhq-kernel[812]: kernel: healthz not ready: EACCES mkdir /srv/aidenhq/data/kernel-scratch\\n'
`,
  "systemd-run": `#!/usr/bin/env bash\nprintf 'systemd-run %s\\n' "$*" >> "$CALLS"\n`,
  // The real node, except that with ctrl/fail-mark-pending a generation's `mark <n> pending` answers like a ledger on a
  // read-only or full disk. The revert records that state before it restarts the kernel, so a test can see whether a write
  // that cannot land stops the revert or is skipped (and the restart goes ahead unrecorded).
  node: `#!/usr/bin/env bash
if [ -f "$CTRL/fail-mark-pending" ] && [ "\${@: -3:1}" = mark ] && [ "\${@: -1}" = pending ]; then
  echo "generation: generations.jsonl: ENOSPC: no space left on device, write" >&2
  exit 1
fi
exec "${NODE_DIR}/node" "$@"
`,
  // mktemp fails only once a test has dropped ctrl/no-mktemp (the curl fake drops it for ctrl/read-tmp-fails), so the
  // apply's own scratch files before the read still work and only the diagnostic read cannot start.
  mktemp: `#!/usr/bin/env bash
[ -f "$CTRL/no-mktemp" ] && { echo "mktemp: failed to create file: No space left on device" >&2; exit 1; }
exec /usr/bin/mktemp "$@"
`,
  // ctrl/read-tmp-fails drops ctrl/no-mktemp at the first health probe, so only the diagnostic reads (which run after the
  // probe) cannot create their scratch file, not the apply's own earlier mktemp calls.
  curl: `#!/usr/bin/env bash\n[ -f "$CTRL/kernel-down" ] && [ -f "$CTRL/read-tmp-fails" ] && : > "$CTRL/no-mktemp"\n[ -f "$CTRL/kernel-down" ] && exit 7\n[ -f "$CTRL/kernel-hang" ] && exit 28\necho ok\n`,
  // A timeout whose kill cannot land: it waits on a reader stuck past any signal, as one in uninterruptible I/O does, so only
  // the apply's own bound can end the read.
  // ctrl/unkillable-timeout makes the supervisor that bounds a journalctl read unkillable (a timeout loading from a failing
  // disk keeps even SIGKILL pending): the apply must not wait on it after its own deadline, or it blocks exactly as on the
  // read it bounded. Every other call is the real timeout.
  timeout: `#!/usr/bin/env bash
j=0
for a in "$@"; do [ "$a" = journalctl ] && j=1; done
[ "$j" = 1 ] && [ -f "$CTRL/unkillable-timeout" ] && { trap '' TERM HUP INT; while :; do sleep 1; done; }
exec /usr/bin/timeout "$@"
`,
  // bun install --cwd <dir> installs the one package the fake kernel/src/apply.ts imports.
  bun: `#!/usr/bin/env bash
printf 'bun %s\\n' "$*" >> "$CALLS"
while [ $# -gt 0 ]; do
  if [ "$1" = --cwd ]; then mkdir -p "$2/node_modules/kernel-dep"; echo '{"name":"kernel-dep","main":"index.js"}' > "$2/node_modules/kernel-dep/package.json"; : > "$2/node_modules/kernel-dep/index.js"; fi
  shift
done
`,
};

/** A host: product and instance repos with bare origins, the product at P1 and the instance at I1 (pinning P1). */
// `deadline`: the whole seconds a health wait may run (the apply compares whole-second clocks); a scenario that waits one out sets 0: it fails at the first probe.
function world({ deadline = "2" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "apply-atomic-"));
  const d = (...p) => join(root, ...p);
  for (const x of ["ctrl", "home", "state", "bin"]) mkdirSync(d(x));
  writeFileSync(d("calls"), "");
  for (const [n, t] of Object.entries(BINS)) exe(d("bin", n), t);
  // The pinned Bun already in place (ops/lib/bun.sh ensureBun): the fake, so nothing is downloaded.
  mkdirSync(d("home", ".local/share/aidenhq/bun-1.4.5"), { recursive: true });
  exe(d("home", ".local/share/aidenhq/bun-1.4.5/bun"), BINS.bun);
  // The product.
  git(root, "init", "-q", "--bare", "-b", "main", "p.git");
  git(root, "clone", "-q", d("p.git"), "pw");
  for (const f of REAL) exe(d("pw", f), readFileSync(join(repo, f), "utf8"));
  for (const [f, t] of Object.entries(FAKES)) { mkdirSync(dirname(d("pw", f)), { recursive: true }); writeFileSync(d("pw", f), t); }
  for (const [f, t] of Object.entries(SCRIPTS)) exe(d("pw", f), t);
  for (const u of ["aidenhq-kernel.service", "aidenhq-apply-recover.service", "aidenhq-backup.service", "aidenhq-backup.timer", "aidenhq-host-metrics.service", "aidenhq-host-metrics.timer", "aidenhq-security-sbom.service", "aidenhq-security-sbom.timer", "aidenhq-ci-runner@.service", "aidenhq-docker-proxy.socket", "aidenhq-docker-proxy.service"]) {
    mkdirSync(d("pw", "ops/units"), { recursive: true });
    // The host-metrics, security-sbom, CI runner and Docker socket proxy units are the product's own: the apply compares the
    // installed copy with them.
    writeFileSync(d("pw", "ops/units", u), /^aidenhq-(host-metrics|security-sbom|ci-runner@?|docker-proxy)\./.test(u) ? readFileSync(join(repo, "ops/units", u), "utf8") : `[Unit]\nDescription=${u}\n`);
  }
  // The one service image the product builds, from svc/ (the fake compose config names it as the build context).
  mkdirSync(d("pw", "svc"));
  writeFileSync(d("pw", "svc/Dockerfile"), "FROM scratch\n");
  writeFileSync(d("pw", ".gitignore"), "config/\ndata/\nconfig.next/\ncompose.modules.yaml\ncompose.modules.next.yaml\nnode_modules/\n");
  const commitProduct = (version, extra = {}, remove = []) => {
    writeFileSync(d("pw", "VERSION"), `${version}\n`);
    for (const [f, t] of Object.entries(extra)) writeFileSync(d("pw", f), t);
    for (const f of remove) rmSync(d("pw", f), { force: true });
    git(d("pw"), "add", "-A");
    git(d("pw"), "commit", "-q", "-m", `product ${version}`);
    git(d("pw"), "push", "-q", "origin", "HEAD:main");
    return git(d("pw"), "rev-parse", "HEAD");
  };
  const p1 = commitProduct("1");
  git(root, "clone", "-q", d("p.git"), "prod");
  mkdirSync(d("prod", "scripts/node_modules"), { recursive: true });
  // The user unit dir the fake systemd-analyze names, with the default target the runner tests' `.wants` dir belongs to: a
  // dependency dir of a target that has no unit file is not loaded, so every target they use must exist.
  mkdirSync(d("home", ".config/systemd/user"), { recursive: true });
  for (const t of ["default.target", "timers.target"]) writeFileSync(d("home", ".config/systemd/user", t), `[Unit]\nDescription=${t}\n`);
  // A host that has applied P1 before (a first install has no applied-product: see the fresh-install test).
  mkdirSync(d("prod", "data"), { recursive: true });
  writeFileSync(d("prod", "data/applied-product"), `${p1}\n`);
  // The instance.
  git(root, "init", "-q", "--bare", "-b", "main", "i.git");
  git(root, "clone", "-q", d("i.git"), "iw");
  const commitInstance = (product, extra = "") => {
    writeFileSync(d("iw", "instance.yaml"), `product: ${product}\n${extra}`);
    git(d("iw"), "add", "-A");
    git(d("iw"), "commit", "-q", "-m", `pin ${product.slice(0, 7)}`);
    git(d("iw"), "push", "-q", "origin", "HEAD:main");
    return git(d("iw"), "rev-parse", "HEAD");
  };
  const i1 = commitInstance(p1);
  git(root, "clone", "-q", d("i.git"), "inst");
  const env = () => ({
    PATH: `${d("bin")}:${NODE_DIR}:/usr/bin:/bin`, HOME: d("home"), AIDENHQ_STATE_DIR: d("state"), AIDENHQ_INSTANCE_DIR: d("inst"),
    CTRL: d("ctrl"), CALLS: d("calls"), AIDENHQ_PUBLIC_FW_FILE: d("ctrl/public-fw"), AIDENHQ_HEALTH_DEADLINE_S: deadline, AIDENHQ_KERNEL_DEADLINE_S: deadline, AIDENHQ_HEALTH_INTERVAL_S: "0.2", AIDENHQ_KERNEL_READ_S: "1",
    // The fakes and scripts an apply runs are TypeScript, and node strips their types again on every start without a cache.
    NODE_COMPILE_CACHE: d("node-cache"),
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  });
  const sh = (script, ...args) => new Promise((resolve) => {
    execFile("bash", [script, ...args], { cwd: d("prod"), env: env() }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, out: `${stdout}${stderr}` }));
  });
  const run = (...args) => sh("ops/apply-config.sh", ...args);
  // An apply in its own process group, to kill: the group (SIGKILL, as a host loses it) or just its shell.
  const start = (...args) => {
    const child = spawn("bash", ["ops/apply-config.sh", ...args], { cwd: d("prod"), env: env(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b) => { out += b; });
    child.stderr.on("data", (b) => { out += b; });
    const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, out })));
    return { child, done };
  };
  const gens = () => (existsSync(d("state/generations.jsonl")) ? readFileSync(d("state/generations.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const head = (r) => git(d(r), "rev-parse", "HEAD");
  // What an auto-revert of a product move leaves: the failed generation's instance (the instance's main, not moved) with the
  // last known good's pin, as a local commit on it, detached, and recorded on the revert's generation.
  const revertedTo = (product) => {
    assert.equal(git(d("inst"), "rev-parse", "HEAD^"), git(d("inst"), "rev-parse", "origin/main"), "built on the instance's main");
    assert.equal(git(d("inst"), "show", "HEAD:instance.yaml"), `product: ${product}`);
    assert.equal(gens().at(-1).instance, head("inst"));
    assert.throws(() => git(d("inst"), "symbolic-ref", "-q", "HEAD"), "detached");
  };
  return { d, p1, i1, commitProduct, commitInstance, run, start, sh, gens, head, revertedTo, env, calls: () => readFileSync(d("calls"), "utf8") };
}

// The tests share nothing (each builds its own world), so they run side by side, as `node:test`'s `concurrency: true` did.
(NOT_LINUX ? describe.skip : describe.concurrent)("the apply as one generation", () => {
test("a first apply seeds the running pair as the last known good, validates, switches and marks itself good", async () => {
  const w = world();
  writeFileSync(w.d("ctrl/df-reclaim-bytes"), "750000000\n"); // the fake's df drops 0.75 GB per builder prune: the reclaim records the difference
  const r = await w.run();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(w.gens().map((g) => [g.n, g.health, g.product, g.instance]), [[1, "good", w.p1, w.i1], [2, "good", w.p1, w.i1]]);
  assert.equal(w.gens().at(-1).reclaimed_bytes, 1500000000, "the reclaim records the bytes docker system df shows it freed");
  assert.ok(r.out.indexOf("apply timing: validate") < r.out.indexOf("apply timing: compose"), r.out);
  assert.match(readFileSync(w.d("state/apply-2.log"), "utf8"), /generation 2 is good/);
  assert.ok(!existsSync(w.d("prod/config.next")), "the staged copy is cleaned up after the switch");
  // The board mounts this mirror, and it must match the real file after an append and after a mark (which replaces it by
  // rename). The board mounts its directory, never the file: a bind mount of the file would keep the inode a rename replaces.
  assert.equal(readFileSync(w.d("state/board/generations.jsonl"), "utf8"), readFileSync(w.d("state/generations.jsonl"), "utf8"));
  const board = YAML.parse(readFileSync(join(repo, "compose.yaml"), "utf8")).services.board.volumes.find((v) => String(v).endsWith(":/generations:ro"));
  assert.ok(board, "the board mounts the generations mirror");
  assert.match(board, /\/board:\/generations:ro$/, `the mirror's directory, not the file: ${board}`);
});

test("a product move dumps the warehouse beside validate and recreates only after it; a failed dump refuses before anything stops", async () => {
  const w = world();
  writeFileSync(w.d("ctrl/expect-dump"), "");
  w.commitInstance(w.commitProduct("2"));
  const r = await w.run();
  assert.equal(r.status, 0, r.out);
  const calls = w.calls(), at = (s) => calls.indexOf(s);
  assert.ok(calls.includes("pull saw the dump running"), `the dump started before validate's pull: ${calls}`);
  assert.ok(at("compose pull") >= 0 && at("compose pull") < at("dump taken"), `validate's pull ran while the dump was taken: ${calls}`);
  assert.ok(at("dump taken") < at("dump published") && at("dump published") < at("recreate dumped=1"), `nothing is recreated before the dump is kept, and compose takes no second one: ${calls}`);
  const f = world();
  writeFileSync(f.d("ctrl/fail-dump"), "");
  f.commitInstance(f.commitProduct("2"));
  const bad = await f.run();
  assert.notEqual(bad.status, 0, bad.out);
  assert.deepEqual([f.gens().at(-1).health, f.gens().at(-1).reason], ["refused", "the warehouse dump failed (exit 3)"]);
  assert.ok(!f.calls().includes("recreate") && !f.calls().includes("dump published"), "nothing was recreated or rotated");
});

// three applies that each failed an image build left ~10 GB of layers and cache with nothing at apply time to
// reclaim them (the only prunes ran at the end of a successful switch). The reclaim now runs after EVERY apply: on a refused
// apply it still runs the builder and image prunes and the one-off sweep, records what it freed on the generation, and leaves
// the apply refused (exit 1) exactly as before.
test("a refused apply runs the reclaim (the builder and image prunes and the one-off sweep) and is still refused", async () => {
  const w = world();
  w.commitInstance(w.p1, "broken: true\n");
  const r = await w.run();
  assert.notEqual(r.status, 0, r.out);
  const g = w.gens().at(-1);
  assert.equal(g.health, "refused", "the generation is still refused");
  const calls = w.calls();
  assert.match(calls, /^docker builder prune -af --max-used-space \d+GB$/m, calls);
  assert.match(calls, /^docker image prune -af --filter until=48h --filter label!=aidenhq\.keep=true$/m, calls);
  // The one-off sweep (ops/prune-docker.sh) runs the same way: its first docker call lists the labelled one-offs.
  assert.match(calls, /^docker ps -aq --filter label=aidenhq\.oneoff=1$/m, "the one-off container sweep runs too");
  // The refusal ran the reclaim even though it never switched: the reclaim calls come after the refusal's reason in the log.
  assert.match(readFileSync(w.d("state/apply-2.log"), "utf8"), /reclaim: freed/);
  assert.equal(typeof g.reclaimed_bytes, "number", "the generation row carries a plain byte count");
  // Exactly once: the reclaim is not also run at the end of a switch this apply never reached.
  assert.equal((calls.match(/^docker builder prune -af --max-used-space \d+GB$/gm) ?? []).length, 1, "one reclaim per apply");
});

// The generation-artifact retention: apply-<n>.log/.baseline and local-builds/<n>.json are pruned for generations other
// than the current pin, the last known good, and the two generations before it; the running apply's own log is never removed.
test("generation artifacts keep the current pin, the LKG and the two before it, and drop older refused generations", async () => {
  const w = world();
  const state = w.d("state");
  const write = (f, t = "x\n") => writeFileSync(join(state, f), t);
  const artifacts = (n) => [`apply-${n}.log`, `apply-${n}.baseline`, `local-builds/${n}.json`];
  // A product/instance pair other than this apply's, so it is not read as "already applied" and the run appends its own
  // generation (8) instead of short-circuiting.
  const old = { product: "a".repeat(40), instance: "b".repeat(40) };
  const rows = [
    { n: 1, at: "t", ...old, health: "refused" },
    { n: 2, at: "t", ...old, health: "good" },
    { n: 3, at: "t", ...old, health: "good" },
    { n: 4, at: "t", ...old, health: "refused" },
    { n: 5, at: "t", ...old, health: "good" },
    { n: 6, at: "t", ...old, health: "good" },
  ];
  writeFileSync(join(state, "generations.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  mkdirSync(join(state, "local-builds"), { recursive: true });
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) for (const f of artifacts(n)) write(f);
  const r = await w.run();
  assert.equal(r.status, 0, r.out);
  const gens = w.gens();
  const present = (f) => existsSync(join(state, f));
  // The window the apply's own prune kept: the current pin (newest non-refused), the newest good (the LKG) and the two
  // generations before it, plus the generation this run is writing (the newest).
  const current = gens.filter((g) => g.health !== "refused").at(-1).n;
  const lkg = gens.filter((g) => g.health === "good").at(-1).n;
  const window = new Set([current, lkg, ...gens.filter((g) => g.n < lkg).slice(-2).map((g) => g.n), gens.at(-1).n]);
  for (const g of gens) for (const f of artifacts(g.n)) assert.equal(present(f), window.has(g.n), `${f} (generation ${g.n}, ${g.health})`);
  // Spelled out: the seeded refused generations 1 and 4 are outside the window and their logs, baselines and local-builds
  // copies are gone (the leak: nothing used to remove them); the newer generations' files are kept.
  for (const n of [1, 4]) for (const f of artifacts(n)) assert.ok(!present(f), `pruned: ${f}`);
  for (const n of [6, lkg, current]) for (const f of artifacts(n)) assert.ok(present(f), `kept: ${f}`);
});

// A refused generation's reason is what fleet_generation_status shows the Steward (the log stays on the host), so it must
// carry the compile's error, not only the last line of a multiline diagnostic: a YAML parse error ends with a bare pointer.
test("a refused compile's reason keeps the error message of a multiline diagnostic, on one bounded line", async () => {
  const w = world();
  w.commitInstance(w.p1, "multiline: true\n");
  const r = await w.run();
  assert.notEqual(r.status, 0, r.out);
  const g = w.gens().at(-1);
  assert.equal(g.health, "refused");
  assert.match(g.reason, /^the staged compile failed: compile: Nested mappings are not allowed in compact mappings at line 1, column 4/, g.reason);
  assert.match(g.reason, /a: 1 \| +\^/, "the source pointer follows the message");
  assert.ok(!g.reason.includes("\n"), "one line");
  assert.ok(g.reason.length <= 340, `bounded: ${g.reason.length}`);
});

// A generation whose instance commit moves exposure cannot compile after its own revert unless .env moves with
// settings.exposure: compile refuses a board set up for one mode and configured for another (scripts/compile.ts:106-107),
// so the reverted generation's switch failed and the revert never landed. revertInstance writes both in one step.
test("an auto-revert of an exposure move puts .env back with settings.exposure, so the returning generation compiles", async () => {
  const w = world();
  writeFileSync(w.d("prod/.env"), "AIDENHQ_EXPOSURE=public\nAIDENHQ_PUBLIC_IP=203.0.113.7\nBOARD_LAN_URL=https://203.0.113.7\nAIDENHQ_ADMIN_URL=https://203.0.113.7:8446\nBOARD_LAN_HOSTS=203.0.113.7,127.0.0.1:3121,localhost:3121\n# kept\nOTHER=keep\n");
  w.commitInstance(w.p1, "settings:\n  exposure: public\n");
  assert.equal((await w.run()).status, 0);

  // The switch wrote cloudflare's settings and .env (as ops/setup.sh does), then its apply failed.
  writeFileSync(w.d("prod/.env"), "AIDENHQ_EXPOSURE=cloudflare\nBOARD_LAN_URL=https://board.acme.com\nAIDENHQ_ADMIN_URL=https://signin.acme.com\nBOARD_LAN_HOSTS=board.acme.com,127.0.0.1:3121,localhost:3121\nAIDENHQ_LINK_TTL_HOURS=24\nAIDENHQ_PUBLIC_IP=203.0.113.7\n# kept\nOTHER=keep\n");
  writeFileSync(w.d("ctrl/fail-compose-once"), "");
  const i2 = w.commitInstance(w.p1, "settings:\n  exposure: cloudflare\n  board_hostname: board.acme.com\n  admin_hostname: signin.acme.com\n");
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  assert.deepEqual(g.map((x) => [x.n, x.health]), [[1, "good"], [2, "good"], [3, "failed"], [4, "good"]], r.out);
  assert.equal(g[3].revert_of, 3);
  assert.equal(w.head("prod"), w.p1, "the product is back at the last known good");
  assert.equal(git(w.d("inst"), "rev-parse", "origin/main"), i2, "the instance's main is not moved");
  assert.equal(w.head("inst"), g[3].instance, "the revert's generation runs the reverted instance");
  assert.match(git(w.d("inst"), "show", "HEAD:instance.yaml"), /^  exposure: public$/m, "settings.exposure is back to public");
  assert.equal(w.gens().at(-1).instance, w.head("inst"));
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8"), /exposure: \.env moved to public with settings\.exposure/);
  // .env names public again, with public's URLs, so the returning generation compiled and was marked good.
  const e = readFileSync(w.d("prod/.env"), "utf8");
  assert.match(e, /^AIDENHQ_EXPOSURE=public$/m);
  assert.match(e, /^BOARD_LAN_URL=https:\/\/203\.0\.113\.7$/m);
  assert.match(e, /^AIDENHQ_ADMIN_URL=https:\/\/203\.0\.113\.7:8446$/m);
  assert.match(e, /^BOARD_LAN_HOSTS=203\.0\.113\.7,127\.0\.0\.1:3121,localhost:3121$/m);
  assert.match(e, /^AIDENHQ_LINK_TTL_HOURS=24$/m, "public's links live 24 hours");
  assert.match(e, /^# kept$/m, "lines the revert does not own are kept");
  assert.match(e, /^OTHER=keep$/m);
  assert.doesNotMatch(e, /board\.acme\.com|signin\.acme\.com/, "no cloudflare URL survives");
  assert.equal((e.match(/^AIDENHQ_EXPOSURE=/gm) ?? []).length, 1, "one live AIDENHQ_EXPOSURE line");
});

// revertInstance prints a target line ("<sha> <what it did>") before its last step, the .env exposure rewrite. A failure
// there must fail the revert: revertTo reads the target through `revertInstance`'s own status, so it must not fall through to
// restore module data and re-apply the last known good with a target whose .env exposure no longer agrees (the child then
// fails to compile, after its module data is already replaced).
test("a revert whose .env exposure rewrite fails is reported as failed, not carried on with its printed target", async () => {
  const src = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");
  const revertTo = src.slice(src.indexOf("revertTo() {"), src.indexOf("\n}\n", src.indexOf("revertTo() {")) + 2);
  const d = mkdtempSync(join(tmpdir(), "revert-status-"));
  // genGet/genRestore/genLkg stand in for the generation store; revertInstance fails after printing a target; the child apply
  // and module restore would record themselves if the code reached them.
  const script = `set -euo pipefail
genGet() { case "$1:$2" in "lkg:") echo 5 ;; esac; }
genLkg() { echo 5; }
genRestore() { echo "RESTORED $1" >> ${JSON.stringify(join(d, "calls"))}; }
revertInstance() { echo "deadbeefcafe0000000000000000000000000000 the instance commit is reverted"; return 1; }
${revertTo}
revertTo 6 "the health check failed" /log || echo "ret=1" >> ${JSON.stringify(join(d, "calls"))}`;
  writeFileSync(join(d, "calls"), "");
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8", cwd: d });
  assert.match(r.stdout + r.stderr, /does not revert cleanly: nothing was reverted/, "the alert says the revert did not land");
  const calls = readFileSync(join(d, "calls"), "utf8");
  assert.doesNotMatch(calls, /RESTORED/, "no module data is restored on a failed revert");
  assert.match(calls, /ret=1/, "revertTo reports the failure");
});

// A revert moves .env to the returning generation's mode, and .env is sourced by the apply (set -a; . ./.env) before compile
// can check a hostname. instance.yaml is data, not a script: a board_hostname/admin_hostname carrying shell syntax must be
// refused, never written verbatim into .env where it would run as the service user.
test("a revert refuses a cloudflare hostname that is not a DNS name instead of writing it into .env", async () => {
  const src = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");
  // setting_of (the YAML parser) is covered on its own; this test is about revertEnvExposure refusing a bad hostname, so a
  // simple read of the fixture stands in for it.
  const settings = `setting_of() { local v; v="$(sed -n "s/^ *$2: *//p" "$1" | head -1)"; v="\${v#\\\"}"; v="\${v%\\\"}"; printf %s "$v"; }`;
  const revertEnv = src.slice(src.indexOf("revertEnvExposure() {"), src.indexOf("\n}\n", src.indexOf("revertEnvExposure() {")) + 2);
  const d = mkdtempSync(join(tmpdir(), "revert-env-"));
  writeFileSync(join(d, ".env"), "AIDENHQ_EXPOSURE=public\n");
  const run = (host: string) => {
    writeFileSync(join(d, "instance.yaml"), `settings:\n  exposure: cloudflare\n  board_hostname: ${JSON.stringify(host)}\n  admin_hostname: signin.acme.com\n`);
    return spawnSync("bash", ["-c", `set -euo pipefail\ncd ${JSON.stringify(d)}\n${settings}\n${revertEnv}\nrevertEnvExposure cloudflare ${JSON.stringify(d)}`], { encoding: "utf8" });
  };
  const bad = run("$(touch pwned).acme.com");
  assert.notEqual(bad.status, 0, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /must be lowercase DNS names/);
  assert.equal(readFileSync(join(d, ".env"), "utf8"), "AIDENHQ_EXPOSURE=public\n", ".env is untouched by a refused rewrite");
  assert.ok(!existsSync(join(d, "pwned")), "the shell syntax never ran");
  const ok = run("board.acme.com");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const e = readFileSync(join(d, ".env"), "utf8");
  assert.match(e, /^AIDENHQ_EXPOSURE=cloudflare$/m);
  assert.match(e, /^BOARD_LAN_URL=https:\/\/board\.acme\.com$/m);
  assert.match(e, /^AIDENHQ_ADMIN_URL=https:\/\/signin\.acme\.com$/m);
});

// The failed path called revertTo as the left side of `||`, and errexit is off inside a function
// called that way. A ledger write that could not land (the `pending` mark the revert records between the child's switch and
// the kernel restart) was therefore skipped, and the kernel was restarted without it, so an interrupted revert could be
// read as a completed one. The revert keeps errexit of its own (as switchOver does in main()) and its status is captured:
// the failed write stops it before the restart, its line stays `pending` and is never recorded good, and the apply still
// reclaims before it reports the failure.
test("a ledger write that fails mid-revert stops the revert instead of being skipped", async () => {
  const w = world({ deadline: "0" });
  writeFileSync(w.d("ctrl/break"), "");
  const p2 = w.commitProduct("2", { BAD_HEALTH: "" });
  w.commitInstance(p2);
  writeFileSync(w.d("ctrl/fail-mark-pending"), "");
  writeFileSync(w.d("ctrl/bump-invocations"), "");
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  // The revert stopped at the write it could not land, so its line was never raised from pending: under `revertTo` as the
  // left side of `||` the write was skipped and that same line went good with the kernel restarted unrecorded.
  assert.equal(g[1].health, "failed", `the apply's own generation failed its health check: ${JSON.stringify(g)}`);
  const revert = g.find((x) => x.revert_of === 2);
  assert.ok(revert, `the revert started its own line: ${JSON.stringify(g)}`);
  // The write it could not land ended the revert before the kernel restart, so this line is never raised from pending: the
  // EXIT trap finds it unsettled and a later recovery marks it failed. Called as `||`'s left side instead, the skipped write
  // let the same line go good with the kernel restarted unrecorded, which is exactly what an interrupted revert would then
  // be read as.
  assert.notEqual(revert.health, "good", `the revert is not recorded good: ${JSON.stringify(revert)}`);
  assert.equal(revert.reason, "the apply died mid-run", JSON.stringify(revert));
  assert.ok(revert.recovered_at, "a later apply found it unsettled");
  assert.match(r.out, /ENOSPC/, "the failed write is what stopped it");
  assert.equal(w.head("prod"), g[0].product, "the revert's switch itself completed on the last known good; only its ledger write stopped it");
  // The reclaim is not skipped because the revert failed: the failed generation still records what it freed.
  assert.equal(typeof g[1].reclaimed_bytes, "number", `the failed generation's line carries its reclaim: ${JSON.stringify(g[1])}`);
  assert.match(readFileSync(w.d("state/apply-2.log"), "utf8"), /reclaim: freed/);
});

// A revert of a change that is not an exposure move must leave .env exactly as it was (a comment, a line order and all):
// the exposure rewrite is keyed on the revert actually changing settings.exposure.
test("an auto-revert of a non-exposure instance change leaves .env untouched", async () => {
  const w = world();
  const env = "AIDENHQ_EXPOSURE=local\nBOARD_LAN_URL=http://localhost:3121\n# a comment kept as it is\nOTHER=keep\n";
  writeFileSync(w.d("prod/.env"), env);
  w.commitInstance(w.p1, "settings:\n  exposure: local\n");
  assert.equal((await w.run()).status, 0);
  writeFileSync(w.d("ctrl/fail-compose-once"), "");
  w.commitInstance(w.p1, "settings:\n  exposure: local\n  company_name: acme\n");
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  assert.equal(w.gens().at(-1).health, "good", "the revert landed");
  assert.equal(readFileSync(w.d("prod/.env"), "utf8"), env);
});

// A revert's own line is recorded good only by the parent, after it has seen the template systemd ends with: the child that
// re-applies the last known good leaves the line pending when the parent asked it to verify (AIDENHQ_REVERT_VERIFY), so an
// apply that dies between the two is found unsettled by the next one rather than read as a good revert.
test("a revert whose parent asked to verify leaves its generation pending", async () => {
  const w = world();
  const units = w.d("home/.config/systemd/user");
  const wants = join(units, "default.target.wants");
  const shipped = readFileSync(join(repo, "ops/units/aidenhq-ci-runner@.service"), "utf8");
  mkdirSync(wants, { recursive: true });
  // The install link points at the unit-dir template, which must exist for the name to resolve (an enabled instance).
  writeFileSync(join(units, "aidenhq-ci-runner@.service"), "[Unit]\nDescription=old\n");
  symlinkSync(join(units, "aidenhq-ci-runner@.service"), join(wants, "aidenhq-ci-runner@3.service"));
  writeFileSync(w.d("ctrl/runners"), "aidenhq-ci-runner@3.service\n");
  // The world starts with P1 already applied (data/applied-product), so apply it again: the template is what this switch installs.
  const first = await w.run("--force");
  assert.equal(first.status, 0, first.out);
  const good = w.gens().at(-1);
  assert.equal(good.health, "good");
  assert.equal(readFileSync(join(units, "aidenhq-ci-runner@.service"), "utf8"), shipped, "the switch installed P1's template");
  // The parent's child: the same re-apply, told to leave the verdict to the parent.
  // The work script is the locked entry point's body: hand it fd 9 on data/apply.lock as ops/apply-config.sh does.
  const child = await new Promise<{ status: number; out: string }>((resolve) => {
    execFile("bash", ["-c", `exec 9>>data/apply.lock; flock 9; exec bash ops/apply-config-work.sh --generation ${good.n}`],
      { cwd: w.d("prod"), env: { ...w.env(), AIDENHQ_APPLY_LOCKED: "1", AIDENHQ_REVERT_VERIFY: "1", AIDENHQ_REVERT_OF: String(good.n) } },
      (error, stdout, stderr) => resolve({ status: error ? (error.code as number) : 0, out: `${stdout}${stderr}` }));
  });
  assert.equal(child.status, 0, child.out);
  const revert = w.gens().at(-1);
  assert.notEqual(revert.n, good.n, "the child recorded its own generation");
  assert.equal(revert.health, "pending", "not good until the parent checks the template");
  assert.equal(revert.revert_of, good.n);
  assert.match(child.out, /the revert's template check decides it/);
  // The template is that generation's, so the parent's check would have passed it: nothing here rewrote it.
  assert.equal(readFileSync(join(units, "aidenhq-ci-runner@.service"), "utf8"), shipped);
});

// The operator masks the template itself (`systemctl --user mask aidenhq-ci-runner@`, a /dev/null link): writing the template
// over /dev/null would let every retained install link start again.
test("an apply never writes over a masked runner template", async () => {
  const w = world();
  const units = w.d("home/.config/systemd/user");
  symlinkSync("/dev/null", join(units, "aidenhq-ci-runner@.service"));
  writeFileSync(w.d("ctrl/masked"), "aidenhq-ci-runner@.service\n");
  const r = await w.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ci runner unit template is masked: left as it is/);
  assert.equal(readlinkSync(join(units, "aidenhq-ci-runner@.service")), "/dev/null", "the mask is kept");
});

// A copied runner template systemd never reloaded is not what runs: a failed daemon-reload fails the switch, so the
// generation is not marked good (the `cp && systemctl && echo` form would swallow it under errexit).
test("a failed runner daemon-reload fails the switch instead of marking the generation good", async () => {
  const w = world();
  writeFileSync(w.d("home/.config/systemd/user/aidenhq-ci-runner@.service"), "[Unit]\nDescription=old\n");
  writeFileSync(w.d("ctrl/runner-reload-fails"), "");
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /generation 2 failed: the switch failed \(exit 1\) at step `return 1`/, "the switch names the failing step");
  rmSync(w.d("ctrl/runner-reload-fails"));
  const before = w.calls();
  const retry = await w.run("--force");
  assert.equal(retry.status, 0, retry.out);
  assert.match(w.calls().slice(before.length), /daemon-reload/, "the retry reloads although the file already matches");
});

// the vault recovery key's move out of the vault is cleanup of a key already copied home, and every apply from
// 2026.11.30.1 on ran it inside the switch's `set -e` subshell. A `shred -u` that cannot remove the vault copy (root-owned
// after a restore, or a read-only vault dir) exited 1 and took the whole upgrade down; the key was already safe, so the
// switch must print a NOTICE and carry on, leaving the vault copy where it is.
test("a vault recovery key the apply user cannot remove leaves the generation good, keeps the key, and logs a NOTICE", async () => {
  const w = world();
  const secrets = w.d("home/.config/aidenhq");
  mkdirSync(secrets, { recursive: true });
  const key = join(secrets, "vault_recovery_key");
  const bytes = "rk-0123456789abcdef\n";
  writeFileSync(key, bytes);
  // The user owns the file but cannot write it: `shred -u` fails to open it, exactly as a root-owned vault copy does.
  chmodSync(key, 0o400);
  const r = await w.run();
  assert.equal(r.status, 0, r.out);
  assert.equal(w.gens().at(-1).health, "good", "the cleanup no longer fails the switch");
  assert.ok(existsSync(key), "the vault copy is still there (nothing destroyed)");
  assert.equal(readFileSync(key, "utf8"), bytes, "its bytes are untouched");
  assert.equal(readFileSync(w.d("home/aidenhq-vault-recovery.txt"), "utf8"), "rk-0123456789abcdef", "the home copy holds the key, without the newline");
  const log = readFileSync(w.d("state/apply-2.log"), "utf8");
  assert.match(log, /NOTICE: the vault recovery key at .*vault_recovery_key could not be removed/, "the failure is a NOTICE");
  assert.match(log, /generation 2 is good: the last known good/);
});

// the switch recorded only `the switch failed (exit 1)`, so fleet_generation_status, the ApplyFailed alert and
// the card outcome named no step. The ERR trap in the switch's subshell records the failing command in the log and in the
// generation's reason, on one bounded line (both are an alert label and a card outcome).
test("a failed switch step is named in the generation's reason and the switch log", async () => {
  const w = world();
  assert.equal((await w.run()).status, 0);
  writeFileSync(w.d("ctrl/fail-compose-once"), "");
  const p2 = w.commitProduct("2");
  w.commitInstance(p2);
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  const failed = g.find((x) => x.health === "failed");
  assert.ok(failed, `a generation failed: ${JSON.stringify(g)}`);
  assert.match(failed.reason, /^the switch failed \(exit 1\) at step `/, failed.reason);
  assert.match(failed.reason, /compose-recreate\.sh/, `the failing step is named: ${failed.reason}`);
  assert.ok(!failed.reason.includes("\n"), "one line");
  assert.ok(failed.reason.length <= 400, `bounded: ${failed.reason.length}`);
  const log = readFileSync(failed.log, "utf8");
  assert.match(log, /the switch failed \(exit 1\) at step `.*compose-recreate\.sh/, "the log carries the step too");
  assert.match(log, new RegExp(`generation ${failed.n} failed: the switch failed \\(exit 1\\) at step`), "and the generation line names it");
});

test("A14: a post-apply health failure reverts to the LKG's product, keeps what the instance gained since, and holds the pair until --force", async () => {
  const w = world({ deadline: "0" });
  assert.equal((await w.run()).status, 0);
  // An instance change pushed after the last known good (an owner's push to the instance's main).
  writeFileSync(w.d("iw", "notes.md"), "hello\n");
  git(w.d("iw"), "add", "notes.md");
  git(w.d("iw"), "commit", "-q", "-m", "notes");
  git(w.d("iw"), "push", "-q", "origin", "HEAD:main");
  writeFileSync(w.d("ctrl/break"), "");
  const p2 = w.commitProduct("2", { BAD_HEALTH: "" });
  const i2 = w.commitInstance(p2);
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  assert.deepEqual(g.map((x) => [x.n, x.health]), [[1, "good"], [2, "good"], [3, "failed"], [4, "good"]]);
  assert.match(g[2].reason, /checks that passed before the apply fail now: kernel \(10\.231\.0\.1:3130\)/);
  assert.equal(g[2].log, w.d("state/apply-3.log"));
  assert.deepEqual([g[3].product, g[3].revert_of, g[3].lkg], [w.p1, 3, 2]);
  assert.equal(w.head("prod"), w.p1, "the product is back at the last known good");
  w.revertedTo(w.p1);
  assert.equal(readFileSync(w.d("inst/notes.md"), "utf8"), "hello\n", "what the instance gained since the last known good is kept");
  assert.equal(git(w.d("inst"), "rev-parse", "origin/main"), i2, "the instance's origin/main is not moved");
  const reverted = w.head("inst");
  assert.equal(readFileSync(w.d("prod/data/applied-product"), "utf8").trim(), w.p1);
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8"), /apply alert: generation 3 failed \(checks that passed .*\) and was reverted to generation 2/);
  // The owner's alert: the monitoring textfile the ApplyFailed rule reads.
  mkdirSync(w.d("data/modules/monitoring/textfile"), { recursive: true });
  execFileSync("bash", [join(repo, "ops/host-metrics.sh")], { env: { PATH: `${w.d("bin")}:/usr/bin:/bin`, HOME: w.d("home"), AIDENHQ_DATA_DIR: w.d("data"), AIDENHQ_STATE_DIR: w.d("state") } });
  assert.match(readFileSync(w.d("data/modules/monitoring/textfile/generations.prom"), "utf8"), /^aidenhq_apply_failed\{n="3",health="failed",.*log=".*apply-3\.log"\} 1$/m);

  // Held: main still resolves to the failed pair, so a plain apply (the runner's) is refused and changes nothing.
  const held = await w.run();
  assert.equal(held.status, 1, held.out);
  assert.match(held.out, /failed its health check as generation 3 .* --force/);
  assert.equal(w.gens().length, 4, "no new generation");
  assert.equal(w.head("prod"), w.p1);
  assert.equal(w.head("inst"), reverted);

  // --force from the owner's shell, with the fault gone: it applies, and the instance is back on main.
  rmSync(w.d("ctrl/break"));
  const retry = await w.run("--force");
  assert.equal(retry.status, 0, retry.out);
  assert.deepEqual(w.gens().at(-1), { ...w.gens().at(-1), product: p2, instance: i2, health: "good" });
  assert.equal(w.head("prod"), p2);
  assert.equal(git(w.d("inst"), "symbolic-ref", "--short", "HEAD"), "main");
});

// The failed-revert alert names `sudo ops/rollback.sh <lkg>`, but the apply that command starts belongs to the instance
// user: it reads their HOME, writes their ~/.config/systemd/user and drives `systemctl --user`, none of which root's own
// session has. Run as root, ops/rollback.sh hands itself to that user before reading .env or applying. The stubs here stand
// in for the root check, the host's user records and runuser, so the real script's own block runs: the instance user is the
// owner of the checkout .env names — the service account setup was given, not necessarily the admin who typed `sudo` —
// then this checkout's owner, then the sudo caller; never root, and it refuses when no non-root user is found.
test("the rollback the failed-revert alert names re-execs as the instance's user, never root", () => {
  const w = world();
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
  // A checkout of its own (the real script, a .env beside ops/): the alert's command runs there, on a host where the instance
  // checkout `svc` owns, the product checkout `admin` owns, and the sudo caller is `admin`.
  const co = mkdtempSync(join(tmpdir(), "rollback-asuser-"));
  mkdirSync(join(co, "ops"), { recursive: true });
  const script = join(co, "ops", "rollback.sh");
  copyFileSync(join(repoRoot, "ops/rollback.sh"), script);
  writeFileSync(join(w.d("bin"), "id"), '#!/bin/sh\n[ "$1" = -u ] || exec /usr/bin/id "$@"\n[ -n "$2" ] && { echo 1000; exit 0; }\necho 0\n');
  writeFileSync(join(w.d("bin"), "getent"), `#!/bin/sh
[ "$1" = passwd ] || exit 1
case "$2" in svc) echo "svc:x:1001:1001::/home/svc:/bin/bash" ;; admin) echo "admin:x:1002:1002::/home/admin:/bin/bash" ;; *) exit 1 ;; esac
`);
  writeFileSync(join(w.d("bin"), "stat"), `#!/bin/sh
case "$*" in *"$INST_DIR"*) echo svc ;; *) echo admin ;; esac
`);
  // The hand-over is recorded; the dirty-checkout guard runs `runuser -u <user> -- git …` first and needs a real answer, so
  // a git call is delegated to the real git (as the owner would see it) and anything else is the hand-over.
  writeFileSync(join(w.d("bin"), "runuser"), `#!/bin/sh
[ "$4" = git ] || { printf "%s\\n" "$*" > "$CTRL/handoff"; exit 0; }
shift 4
exec /usr/bin/git "$@"
`);
  for (const f of ["id", "getent", "stat", "runuser"]) chmodSync(join(w.d("bin"), f), 0o755);
  const env = () => ({ ...w.env(), INST_DIR: w.d("inst"), PATH: `${w.d("bin")}:${NODE_DIR}:/usr/bin:/bin` });
  const handoff = () => readFileSync(join(w.d("ctrl"), "handoff"), "utf8").trim();
  const as = (who: string) => "-u " + who + " -- env HOME=/home/" + who + " XDG_RUNTIME_DIR=/run/user/1000 bash " + script + " 7 --plan";
  // A checkout is a git repo (the guard reads its state as its owner), committed clean.
  execFileSync("git", ["init", "-q"], { cwd: co });
  execFileSync("git", ["add", "-A"], { cwd: co });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "checkout"], { cwd: co });
  // Setup was given AIDENHQ_USER=svc, so the instance checkout is svc's; an admin's own `sudo` must still land on svc.
  writeFileSync(join(co, ".env"), `AIDENHQ_INSTANCE_DIR=${w.d("inst")}\n`);
  execFileSync("bash", [script, "7", "--plan"], { cwd: co, env: { ...env(), SUDO_USER: "admin" } });
  assert.equal(handoff(), as("svc"), "the instance's user, not the admin who ran sudo");
  // Root never runs a modified checkout: the script was read from it already, so a tracked change refuses before the
  // hand-over (a clean tree is what an admin's checkout is; untracked files are allowed).
  execFileSync("bash", [script, "7", "--plan"], { cwd: co, env: { ...env(), SUDO_USER: "admin" } });
  assert.equal(handoff(), as("svc"), "a clean checkout hands over as usual");
  writeFileSync(join(co, "ops", "rollback.sh"), readFileSync(script, "utf8") + "\n# local edit\n");
  assert.throws(() => execFileSync("bash", [script, "7", "--plan"], { cwd: co, env: { ...env(), SUDO_USER: "admin" }, stdio: ["ignore", "pipe", "pipe"] }),
    (e: { stderr?: Buffer }) => /refusing to run a checkout with local changes as root/.test(String(e.stderr)), "a dirty checkout is refused, never run as root");
  execFileSync("git", ["checkout", "--", "ops/rollback.sh"], { cwd: co });
  const clean = () => { execFileSync("git", ["add", "-A"], { cwd: co }); execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "env", "--allow-empty"], { cwd: co }); };
  // No .env (or it names no path): this checkout's owner answers, the sudo caller only after that.
  writeFileSync(join(co, ".env"), ""); clean();
  execFileSync("bash", [script, "7", "--plan"], { cwd: co, env: { ...env(), SUDO_USER: "admin" } });
  assert.equal(handoff(), as("admin"), "with no instance owner to read, the product checkout's owner is used");
  // Nothing names a non-root user: it stops and says who to run it as rather than apply under root.
  writeFileSync(join(w.d("bin"), "getent"), '#!/bin/sh\nexit 1\n');
  assert.throws(() => execFileSync("bash", [script, "7", "--plan"], { cwd: co, env: { ...env(), SUDO_USER: "root" }, stdio: ["ignore", "pipe", "pipe"] }),
    (e: { stderr?: Buffer }) => /run this as the host's AidenHQ user, not root/.test(String(e.stderr)), "it refuses rather than apply as root");
});

// ops/rollback.sh (and the alert a failed revert names) goes through applyGeneration, not revertInstance, so its .env
// exposure rewrite is its own. A rollback to a generation from another exposure must move .env to that generation's mode
// before anything it runs: compile refuses .env's exposure against the returning settings.exposure at the switch, and after
// the module data is replaced that leaves a module stopped on older data with no completed rollback.
test("a manual rollback to a generation from another exposure moves .env with it before any module data", () => {
  const src = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");
  const fn = src.slice(src.indexOf("applyGeneration() {"), src.indexOf("\n}\n", src.indexOf("applyGeneration() {")) + 2);
  const exposure = fn.indexOf("revertEnvExposure");
  const plan = fn.indexOf("genJs plan");
  const restore = fn.indexOf("genRestore \"$mod\"");
  assert.ok(exposure > 0, "applyGeneration rewrites .env's exposure for a rollback");
  assert.ok(exposure < plan && exposure < restore, "before it plans or restores any module data, and only then");
  assert.ok(fn.slice(0, exposure).includes('if [ -z "${AIDENHQ_REVERT_OF:-}" ]'), "the auto-revert keeps its own (revertInstance's) rewrite");
  // It reads the returning generation's instance.yaml, not the tree's: the checkout comes after the data restore.
  assert.match(fn.slice(fn.indexOf('if [ -z "${AIDENHQ_REVERT_OF:-}" ]'), exposure), /git -C "\$inst" show "\$instance:instance.yaml"/);
});

test("an auto-revert whose data restore fails stops there, and the rollback its alert names puts the data back", async () => {
  const w = world({ deadline: "0" });
  // Module acme's data at data_version 0, then a product that migrates it to 1 and fails its health check.
  mkdirSync(w.d("prod/data/modules/acme/state"), { recursive: true });
  writeFileSync(w.d("prod/data/modules/acme/state/db.txt"), "v0\n");
  assert.equal((await w.run()).status, 0);
  writeFileSync(w.d("ctrl/break"), "");
  writeFileSync(w.d("ctrl/badrestore"), "");
  const p2 = w.commitProduct("2", { BAD_HEALTH: "", DATA_VERSION: "1" });
  w.commitInstance(p2);
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  assert.deepEqual(g.map((x) => [x.n, x.health]), [[1, "good"], [2, "good"], [3, "failed"]], "no revert generation, nothing marked good");
  assert.ok(g[2].snapshot, "the failed generation took a snapshot");
  assert.equal(w.head("prod"), p2, "the last known good's product was not re-applied");
  assert.equal(readFileSync(w.d("prod/data/applied-product"), "utf8").trim(), p2);
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8"), /apply alert: generation 3 failed .* putting acme's data back from .* failed, so generation 2 was not re-applied/);
  assert.doesNotMatch(readFileSync(w.d("state/apply-3.log"), "utf8"), /was reverted to generation 2/);
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8"), /run ops\/rollback\.sh 2 from the owner's shell/);
  // What the alert says to do, once the cause is fixed: the rollback puts acme's data back from generation 3's snapshot, even
  // from a restore cut off between its renames (only .replaced-acme left).
  renameSync(w.d("prod/data/modules/acme"), w.d("prod/data/modules/.replaced-acme"));
  rmSync(w.d("ctrl/badrestore"));
  rmSync(w.d("ctrl/break"));
  const back = await w.sh("ops/rollback.sh", "2");
  assert.equal(back.status, 0, back.out);
  assert.equal(w.gens().at(-1).health, "good");
  assert.equal(w.head("prod"), w.p1);
  assert.equal(readFileSync(w.d("prod/data/modules/acme/state/db.txt"), "utf8"), "v0\n", "acme's data is back to before the migration");
});

const until = async (ok, ms = 20000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 50)); } };

/** Applies p2 and kills it mid-compose: the whole process group with SIGKILL (no trap runs, nothing is left holding the lock). */
async function killedMidCompose(w) {
  assert.equal((await w.run()).status, 0);
  const p2 = w.commitProduct("2");
  const i2 = w.commitInstance(p2);
  writeFileSync(w.d("ctrl/block"), "");
  const { child, done } = w.start();
  await until(() => existsSync(w.d("ctrl/blocked")));
  process.kill(-child.pid, "SIGKILL");
  await done;
  rmSync(w.d("ctrl/block"));
  assert.deepEqual(w.gens().map((g) => [g.n, g.health]), [[1, "good"], [2, "good"], [3, "pending"]]);
  assert.equal(w.head("prod"), p2, "the checkout sits on the new product, half switched");
  return { p2, i2 };
}

const reverted = (w) => {
  const g = w.gens();
  assert.deepEqual(g.map((x) => [x.n, x.health]), [[1, "good"], [2, "good"], [3, "failed"], [4, "good"]]);
  assert.equal(g[2].reason, "the apply died mid-run");
  assert.ok(g[2].recovered_at);
  assert.equal(g[2].log, w.d("state/apply-3.log"));
  assert.deepEqual([g[3].product, g[3].revert_of, g[3].lkg], [w.p1, 3, 2]);
  assert.equal(w.head("prod"), w.p1);
  w.revertedTo(w.p1);
  assert.equal(readFileSync(w.d("prod/data/applied-product"), "utf8").trim(), w.p1);
  // The revert's own worker starts the kernel on the last known good's code and records that: a marker left by the failed
  // generation would say its code still runs.
  assert.ok(readFileSync(w.d("prod/data/kernel-code"), "utf8").trim());
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8"), /generation 3: the apply died mid-run, and no apply is finishing it: reverting[\s\S]*apply alert: generation 3 failed \(the apply died mid-run\) and was reverted to generation 2/);
  // The revert's own line is finalized by the parent, after it checks the template systemd ends with: an apply killed
  // between the child's health check and that check leaves it pending, so the next recovery reverts again.
  assert.match(readFileSync(w.d("state/apply-4.log"), "utf8"), /generation 4: re-applying generation 2[\s\S]*compose: recreated what moved[\s\S]*generation 4 passed its health check; the revert's template check decides it/);
};

test("an apply SIGKILLed mid-compose is reverted to the last known good by the next apply, which then holds the dead pair", async () => {
  const w = world();
  const { p2, i2 } = await killedMidCompose(w);
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  reverted(w);
  assert.match(r.out, /reverted to generation 2/);
  assert.match(r.out, /refusing: product .* failed its health check as generation 3 .* --force/);
  const retry = await w.run("--force");
  assert.equal(retry.status, 0, retry.out);
  assert.deepEqual([w.gens().at(-1).product, w.gens().at(-1).instance, w.gens().at(-1).health], [p2, i2, "good"]);
});

// The parent's own check of a revert (the kernel restart and health verdict after the child exits) runs after the child's log
// is closed, so it would only ever reach the failed generation's log. It is teed into the revert's log too, so the path that
// row records describes the revert rather than just the child's earlier apply of it.
test("a revert's log carries the parent's own kernel restart and health verdict, not only the child's apply", async () => {
  const w = world({ deadline: "0" });
  assert.equal((await w.run()).status, 0);
  writeFileSync(w.d("ctrl/break"), "");
  // Every invocation read is a new one, so the child's kernel-code marker never names the running kernel: the parent must
  // restart it on the last known good's code and take its own health verdict (the case the log path has to cover).
  writeFileSync(w.d("ctrl/bump-invocations"), "");
  const p2 = w.commitProduct("2", { BAD_HEALTH: "" });
  w.commitInstance(p2);
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  assert.deepEqual(g.map((x) => [x.n, x.health]), [[1, "good"], [2, "good"], [3, "failed"], [4, "good"]]);
  assert.match(g[3].reason ?? "", /was restarted on the reverted generation's code and answered every check/,
    `the parent's own verdict decides the revert: ${JSON.stringify(g[3])}`);
  const revertLog = readFileSync(w.d("state/apply-4.log"), "utf8");
  assert.match(revertLog, /generation 4: re-applying generation 2/, "the child's own apply of the generation is there");
  // After the child finished, the parent restarted the kernel on the last known good's code and took its own health verdict;
  // both are the parent's lines, written after the child's closing one.
  assert.match(revertLog, /health: the kernel answers and every check that passed before passes/, "the parent's health check is in the revert log");
  // The child's own health line comes first; the parent's identical verdict is the later one, after the child's closing line.
  assert.ok(revertLog.lastIndexOf("health: the kernel answers") > revertLog.indexOf("generation 4 passed its health check"),
    "the parent's verdict follows the child's, so the log ends with the revert's own check");
});

// The dead-apply recovery runs the same revert, and keeps errexit inside it too: a subshell on the left of `||` would skip a
// ledger write that cannot land and read the interrupted revert as done.
test("a ledger write that fails during a dead apply's recovery stops its revert instead of being skipped", async () => {
  const w = world();
  await killedMidCompose(w);
  writeFileSync(w.d("ctrl/fail-mark-pending"), "");
  writeFileSync(w.d("ctrl/bump-invocations"), "");
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  const g = w.gens();
  assert.ok(g[2].recovered_at, `the dead generation is still marked recovered: ${JSON.stringify(g)}`);
  const revert = g.find((x) => x.revert_of === 3);
  assert.ok(revert, `the revert started its own line: ${JSON.stringify(g)}`);
  assert.notEqual(revert.health, "good", `the revert is not recorded good: ${JSON.stringify(revert)}`);
  assert.match(r.out, /ENOSPC/, "the failed write is what stopped it");
});

// The kernel imports the instance compiler at startup, so its restart is keyed on everything it loads in process (the
// closure of kernel/src/main.ts), not only kernel/ and modules/*/src: a change confined to scripts/ left an old kernel
// running and refused every apply of a tree the host's own compile read cleanly. Each case below is a world of its own, so
// these chains of applies run side by side; a world's first apply installs the unit, so it restarts the kernel.
/** One apply, which must succeed: how many times it restarted the kernel, and what it printed and called. */
async function restartsOf(w, ...args) {
  const from = w.calls().length;
  const r = await w.run(...args);
  assert.equal(r.status, 0, r.out);
  const calls = w.calls().slice(from);
  return { n: (calls.match(/systemctl --user restart aidenhq-kernel\n/g) ?? []).length, out: r.out, why: `${r.out}\n${calls}` };
}
const kernelCode = (w) => readFileSync(w.d("prod/data/kernel-code"), "utf8").split("\n");

test("the kernel restarts when a file it loads at startup changed, and only then", async () => {
  const w = world();
  // The first apply records the closure's hash it left running, with the kernel's invocation.
  assert.equal((await restartsOf(w)).n, 1);
  const marker = readFileSync(w.d("prod/data/kernel-code"), "utf8").trim();
  assert.match(marker, /^[0-9a-f]{40}\n\d+$/, "the closure's hash and the kernel's invocation are recorded");

  // A host that predates the recorded hash (no data/kernel-code) restarts it once, exactly as this patch's own apply must.
  rmSync(w.d("prod/data/kernel-code"));
  let a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
  assert.equal(kernelCode(w)[0], marker.split("\n")[0], "the same code records the same hash");

  // A product change outside the closure (a doc only) restarts nothing: the running kernel already loaded this code.
  const doc = w.commitProduct("1.1", { "README.md": "docs\n" });
  w.commitInstance(doc);
  a = await restartsOf(w, "--force");
  assert.equal(a.n, 0, a.why);

  // A product change confined to scripts/ (in the closure, under neither kernel/ nor modules/*/src) restarts it.
  const p2 = w.commitProduct("2", { "scripts/modules.ts": 'export const marker = "modules 2";\n' });
  w.commitInstance(p2);
  assert.equal(git(w.d("pw"), "diff", "--name-only", doc, p2), "VERSION\nscripts/modules.ts");
  assert.equal(git(w.d("pw"), "diff", "--name-only", doc, p2, "--", "kernel", ":(glob)modules/*/src/**"), "", "nothing the old hand-written roots watched");
  a = await restartsOf(w);
  assert.equal(a.n, 1, a.why);
  assert.match(a.out, /kernel code changed: restarted/);
  assert.notEqual(kernelCode(w)[0], marker.split("\n")[0]);
});

test("the kernel restarts for a changed unit, a settings change it reads at load, and a kernel something else started", async () => {
  const w = world();
  assert.equal((await restartsOf(w)).n, 1);
  // A changed unit still restarts it.
  const p3 = w.commitProduct("3", { "ops/units/aidenhq-kernel.service": "[Unit]\nDescription=kernel v3\n" });
  w.commitInstance(p3);
  let a = await restartsOf(w);
  assert.equal(a.n, 1, a.why);
  assert.match(a.out, /kernel unit installed\/updated/);

  // The kernel's settings are read when the compiler loads, without being imported: their change restarts it too.
  const p4 = w.commitProduct("4", { "kernel/settings.json": '{"settings": {"new_limit": {}}}\n' });
  w.commitInstance(p4);
  a = await restartsOf(w);
  assert.equal(a.n, 1, a.why);

  // A kernel started by something else (a reboot, a worker from before this mechanism) has a new systemd invocation even
  // with the same code: the marker no longer describes the process, so the next apply restarts it.
  writeFileSync(w.d("ctrl/kernel-invocations"), "99\n");
  a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
  assert.equal(kernelCode(w)[1], "100");
});

test("the kernel restarts when the host's .env it reads at startup changed, and only then", async () => {
  const w = world();
  assert.equal((await restartsOf(w)).n, 1);
  // The host's .env is read by the kernel at boot (kernel/src/env.ts), not tracked, so its content is part of what the
  // kernel loads: a changed one restarts it, and an unchanged one does not.
  writeFileSync(w.d("prod/.env"), "# host settings\n");
  let a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
  a = await restartsOf(w, "--force");
  assert.equal(a.n, 0, a.why);
  writeFileSync(w.d("prod/.env"), "# host settings\nAIDENHQ_SETTINGS_NOTE=2\n");
  a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
});

test("the kernel restarts when the job tuning it reads at startup changed, and when its unit is stopped", async () => {
  const w = world();
  assert.equal((await restartsOf(w)).n, 1);
  // The job tuning is read once at kernel startup (sandboxConfig), so a host-only change to it restarts it, as .env's does.
  mkdirSync(w.d("prod/config"), { recursive: true });
  writeFileSync(w.d("prod/config/runner.yaml"), "timeout_minutes: 120\n");
  let a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
  // A stopped unit is started, whatever the marker says.
  writeFileSync(w.d("ctrl/kernel-inactive"), "");
  a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
  assert.match(a.out, /kernel started/);
});

// The one module-table decision made at kernel start is whether the GitHub App setup exists (kernel/src/main.ts reads
// `github` once; the rest of the table is watched live). Enabling github restarts it; an unrelated module does not.
test("the kernel restarts when the github module is enabled, and not for another module", async () => {
  const w = world();
  assert.equal((await restartsOf(w)).n, 1);
  w.commitInstance(w.p1, "modules: monitoring\n");
  let a = await restartsOf(w, "--force");
  assert.equal(a.n, 0, a.why);
  w.commitInstance(w.p1, "modules: monitoring, github\n");
  a = await restartsOf(w, "--force");
  assert.equal(a.n, 1, a.why);
});

// A closure that cannot be listed (here: no kernel/src/main.ts to start from) restarts the kernel rather than skipping it,
// on every apply, so a kernel never keeps code the apply could not read.
test("the kernel restarts on every apply whose closure cannot be listed", async () => {
  const w = world();
  assert.equal((await restartsOf(w)).n, 1);
  const p5 = w.commitProduct("5", {}, ["kernel/src/main.ts"]);
  w.commitInstance(p5);
  for (let i = 0; i < 2; i++) {
    const a = await restartsOf(w, "--force");
    assert.equal(a.n, 1, a.why);
  }
});

// server-manager landed with its container never probed, so "enabled" was all anyone knew. A module service an
// apply starts has no line in the health baseline, so its failure is neither a regression nor a pass: it must gate the
// generation itself, and a container that is only still starting must get the deadline rather than fail at the first probe.

test("a module service this apply starts and that never gets healthy fails the generation", async () => {
  const w = world({ deadline: "0" });
  writeFileSync(w.d("ctrl/new-module-stuck"), "");
  const r = await w.run();
  assert.notEqual(r.status, 0, r.out);
  const g = w.gens().find((x) => x.health === "failed");
  assert.ok(g, r.out);
  assert.match(g.reason, /module services this apply started are not healthy: module service server-manager\/ssh  running starting/, g.reason);
});

test("a module service the baseline has under another module is not excused by it", async () => {
  const w = world({ deadline: "0" });
  writeFileSync(w.d("ctrl/prefix"), "");
  const r = await w.run();
  assert.notEqual(r.status, 0, r.out);
  const g = w.gens().find((x) => x.health === "failed");
  assert.ok(g, r.out);
  assert.match(g.reason, /module services this apply started are not healthy: module service monitoring\/grafana  no container/, g.reason);
});

test("a module service this apply starts is waited on: healthy on its second probe, the generation is good", async () => {
  const w = world();
  writeFileSync(w.d("ctrl/new-module-ok"), "");
  const r = await w.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /health: waiting on module service server-manager\/ssh  running starting/, r.out);
  assert.equal(w.gens().at(-1).health, "good", r.out);
  assert.equal(Number(readFileSync(w.d("ctrl/new-module-probes"), "utf8")), 2, "probed twice before passing");
});

// A manual (non-auto-revert) rollback that changes exposure cannot reconcile the host's root-owned public firewall: this
// apply runs as the instance user, and only ops/vm/setup.sh (root) writes /etc/default/aidenhq-public-fw. Going
// cloudflare->public would restore Caddy behind a firewall still open only for tcp 22; public->cloudflare would leave
// 443/8446 open with nothing behind them. So it refuses before touching anything and names setup, rather than half-roll-back.
// The rewrite, when the host's firewall does agree, must also reach the compile: main() sourced the old .env, and hostEnv
// gives the process value precedence over the file.
test("a manual rollback that changes exposure refuses until the firewall is reconciled, then re-sources .env", () => {
  const src = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");
  const fn = src.slice(src.indexOf("applyGeneration() {"), src.indexOf("\n}\n", src.indexOf("applyGeneration() {")) + 2);
  const fw = fn.indexOf("AIDENHQ_PUBLIC_FW_FILE");
  const rewrite = fn.indexOf("revertEnvExposure");
  const plan = fn.indexOf("genJs plan");
  assert.ok(fw > 0, "the cross-exposure rollback checks the firewall");
  assert.ok(fw < rewrite && fw < plan, "before it rewrites .env or restores data");
  assert.match(fn.slice(fw, fw + 600), /only setup writes it/, "the refusal says the firewall is setup's to write");
  assert.match(fn.slice(fw, fw + 600), /sudo ops\/setup\.sh --unattended --exposure \$env_want/, "and names the command that writes it");
  // The new .env is re-sourced after the rewrite and before the switch (the plan/compile step), so the compile sees it.
  const resrc = fn.indexOf("set -a; . ./.env; set +a");
  assert.ok(resrc > rewrite, "the rewritten .env is re-sourced");
  assert.ok(resrc < plan || resrc < fn.indexOf("switchOver"), "before the compile");
});

// The auto-revert goes through revertInstance, which moves .env when the failed generation changed exposure. Like a manual
// rollback it cannot reconcile the root-owned public firewall: a public host that moved to local (or cloudflare) and failed
// has 443/8446 closed, so rewiring .env back to public without reopening them would pass loopback health checks over a host
// unreachable at its own address. It stops, leaves the instance as the failed generation had it, and names setup.
test("an auto-revert that changes exposure stops when the root-owned firewall says another mode", async () => {
  const w = world();
  writeFileSync(w.d("prod/.env"), "AIDENHQ_EXPOSURE=public\nAIDENHQ_PUBLIC_IP=203.0.113.7\nBOARD_LAN_URL=https://203.0.113.7\nAIDENHQ_ADMIN_URL=https://203.0.113.7:8446\n");
  w.commitInstance(w.p1, "settings:\n  exposure: public\n");
  assert.equal((await w.run()).status, 0);
  // The switch wrote local's settings and .env, closed the public firewall, and its apply then failed.
  const before = readFileSync(w.d("prod/.env"), "utf8");
  writeFileSync(w.d("prod/.env"), "AIDENHQ_EXPOSURE=local\nBOARD_LAN_URL=http://localhost:3121\nAIDENHQ_ADMIN_URL=http://localhost:3120\n");
  writeFileSync(w.d("ctrl/public-fw"), "PUBLIC_IF=eth0\nEXPOSURE=local\n");
  writeFileSync(w.d("ctrl/fail-compose-once"), "");
  const i2 = w.commitInstance(w.p1, "settings:\n  exposure: local\n");
  const r = await w.run();
  assert.equal(r.status, 1, r.out);
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8") + r.out, /cannot be reverted from this apply: the public firewall is set up for local/);
  assert.match(readFileSync(w.d("state/apply-3.log"), "utf8") + r.out, /sudo ops\/setup\.sh --unattended --exposure public/);
  // Nothing was reverted: no good return generation, the instance's main is still the failed commit, .env stays local.
  assert.ok(!w.gens().some((x: { revert_of?: number }) => x.revert_of === 3), "no revert generation");
  assert.equal(git(w.d("inst"), "rev-parse", "HEAD"), i2, "the instance checkout is left as the failed generation had it");
  assert.match(readFileSync(w.d("prod/.env"), "utf8"), /^AIDENHQ_EXPOSURE=local$/m, "the .env was not moved to a mode the firewall does not serve");
  assert.notEqual(before, "");
});
});

// The host's disk reclaim (ops/units/prune-docker.*, ops/prune-docker.sh, ops/apply-config-work.sh) and the Docker disk
// gauge it reports (ops/host-metrics.sh): every prune step runs whatever the ones before it did, a failing step still fails
// the run, only disposable containers that have been STOPPED long enough may go, and the size gauges must come from
// `docker system df` without serving stale numbers (or failing the metrics timer) when Docker cannot answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const service = readFileSync(join(repo, "ops/units/prune-docker.service"), "utf8");
const apply = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");
const fakeDf = (kb) => `#!/usr/bin/env bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x ${kb} 1 1 1%% /\\n'\n`;
// A script's commands, without the comment lines that talk about them.
const commands = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

test("applying a product without the Docker disk collector removes the stale docker.prom", () => {
  // A rollback to a product version from before docker.prom would otherwise leave the last file the newer collector wrote
  // in node-exporter's textfile directory: it would serve those bytes and collect_ok 1 as current, and HostMetricsStale
  // would page on a mtime no running collector can refresh. The apply removes the file and its read cache when the product
  // it applies has no writer for it.
  assert.match(commands(apply), /! grep -q 'write docker\.prom' ops\/host-metrics\.sh/);
  assert.match(commands(apply), /rm -f "\$docker_prom_dir\/docker\.prom" "\$docker_prom_dir\/docker-df\.json"/);
  // And nothing legitimate: while the applied product does write it, the apply leaves both alone.
  assert.match(readFileSync(join(repo, "ops/host-metrics.sh"), "utf8"), /} \| write docker\.prom/);
});


// ops/prune-docker.sh against a fake docker.
function fakeDocker({ containers = [], daemonUp = true, failing = [], restartedBeforeRm = [], diskKb = 260_742_188, cache = "10.52GB", cacheAfter = cache, reclaimable = "0B" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "prune-docker-"));
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  mkdirSync(bin);
  writeFileSync(calls, "");
  // One row per container: id|running|hours-stopped (`never` for a container created and never started)|compose service|
  // computer label|`labelled` when it carries aidenhq.oneoff=1. `ps -aq --filter label=` lists only the labelled ones.
  const rowsFile = join(dir, "rows");
  writeFileSync(rowsFile, containers.map((c) => `${c.id}|${c.running}|${c.finished}|${c.service ?? ""}|${c.computer ?? ""}|${c.oneoff ? "labelled" : ""}`).join("\n") + "\n");
  const seenFile = join(dir, "seen");
  writeFileSync(seenFile, "");
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
rows_file="${rowsFile}"
printf '%s\\n' "$*" >> "${calls}"
fails() { case " ${failing.join(" ")} " in *" $1 "*) return 0 ;; esac; return 1; }
# A step named in \`failing\` exits 1: "builder" fails both forms, "form1" only the first, "image" the image prune, "ps" the one-off listing.
case "$1 $2" in
  "builder prune") : > "${dir}/pruned"; fails builder && exit 1; case "$*" in *--max-used-space*) fails form1 && exit 1 ;; esac ;;
  "image prune") fails image && exit 1 ;;
  # The cache reads \`cache\` before any builder prune ran and \`cacheAfter\` once one has.
  "system df") size="${cache}"; [ -e "${dir}/pruned" ] && size="${cacheAfter}"
    printf '{"Size":"%s","Reclaimable":"%s (50%%)","Type":"Build Cache"}\\n' "$size" "${reclaimable}"; exit 0 ;;
esac
case "$1 $2" in
  "info -f") echo /var/lib/docker; exit ${daemonUp ? 0 : 1} ;;
  "info ") exit ${daemonUp ? 0 : 1} ;;
  "rm "*) fails rm && exit 1; exit 0 ;;
  "ps -aq")
    case "$*" in
      *"label="*) fails ps && exit 1; grep 'labelled$' "$rows_file" | cut -d'|' -f1 ;;
      *) fails relist && exit 1; cut -d'|' -f1 "$rows_file" ;;
    esac
    exit 0 ;;
  "inspect -f")
    id="\${@: -1}"
    fails "inspect-$id" && exit 1
    # The second read of a container that was restarted mid-run: running again, exactly the race the sweep must not delete through.
    case " ${restartedBeforeRm.join(" ")} " in
      *" $id "*)
        if grep -qx "$id" "${seenFile}"; then printf 'true|0001-01-01T00:00:00Z||\\n'; exit 0; fi
        printf '%s\\n' "$id" >> "${seenFile}" ;;
    esac
    while IFS='|' read -r cid running hours service computer oneoff; do
      [ "$cid" = "$id" ] || continue
      case "$hours" in
        never) finished=0001-01-01T00:00:00Z ;;
        *) finished="$(date -u -d "-$hours hours" +%Y-%m-%dT%H:%M:%S.%NZ)" ;;
      esac
      printf '%s|%s|%s|%s\\n' "$running" "$finished" "$service" "$computer"
      exit 0
    done < "$rows_file"
    exit 1 ;;
esac
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(bin, "df"), fakeDf(diskKb));
  chmodSync(join(bin, "df"), 0o755);
  return {
    run: () => {
      const r = spawnSync("bash", [join(repo, "ops/prune-docker.sh")], { env: { PATH: "/usr/bin:/bin", DOCKER: join(bin, "docker"), DF: join(bin, "df") }, encoding: "utf8" });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(calls, "utf8") };
    },
  };
}

test("one run caps the cache at the disk-sized ceiling, prunes images with the rollback retention, and sweeps one-offs", () => {
  const r = fakeDocker().run();
  assert.equal(r.status, 0, r.out);
  // 15% of the stubbed 267 GB disk is 40 GB, under the 45 GB clamp.
  assert.match(r.calls, /^builder prune -af --max-used-space 40GB$/m, r.calls);
  // Records unused for a week go whatever the ceiling.
  assert.match(r.calls, /^builder prune -af --filter until=168h$/m, r.calls);
  assert.match(r.calls, /^image prune -af --filter until=48h --filter label!=aidenhq\.keep=true$/m, r.calls);
  assert.match(r.calls, /^ps -aq --filter label=aidenhq\.oneoff=1$/m, r.calls);
  assert.doesNotMatch(r.calls, /--volumes|volume prune|system prune|container prune/);
});

test("every step runs whatever the ones before it did, and a failing step fails the run", () => {
  // The first builder form is refused (an older CLI): the second is tried, and the run is still clean.
  let r = fakeDocker({ failing: ["form1"] }).run();
  assert.match(r.calls, /--keep-storage 40GB/, r.calls);
  assert.equal(r.status, 0, r.out);
  for (const step of ["builder", "image", "ps"]) {
    r = fakeDocker({ failing: [step], containers: [{ id: "old", running: "false", finished: "30", oneoff: true }] }).run();
    assert.equal(r.status, 1, `${step}: ${r.out}`);
    assert.match(r.calls, /^builder prune/m, `${step}: the builder prune still ran: ${r.calls}`);
    assert.match(r.calls, /^image prune/m, `${step}: the image prune still ran: ${r.calls}`);
    assert.match(r.calls, /^ps -aq --filter label=aidenhq\.oneoff=1/m, `${step}: the one-off sweep still ran: ${r.calls}`);
  }
  r = fakeDocker({ daemonUp: false }).run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /daemon does not answer/);
});

test("only one-offs stopped over a day are removed, and never with their volumes", () => {
  const d = fakeDocker({
    containers: [
      { id: "running", running: "true", finished: "30", oneoff: true },
      { id: "young", running: "false", finished: "2", oneoff: true },
      { id: "old", running: "false", finished: "30", oneoff: true },
      { id: "service", running: "false", finished: "30", service: "warehouse", oneoff: true },
      { id: "box", running: "false", finished: "30", computer: "1", oneoff: true },
      { id: "never", running: "false", finished: "never", oneoff: true },
      // Not labelled aidenhq.oneoff: somebody's hand-started container. The cleanup does not reach it however old it is.
      { id: "handmade", running: "false", finished: "30" },
    ],
  });
  const r = d.run();
  assert.match(r.calls, /^rm old$/m, r.calls);
  // A compose service may be one an apply's snapshot stopped a moment ago, a computer box has its own lifecycle, and a
  // container never started has no stop time to measure the day against.
  assert.doesNotMatch(r.calls, /^rm (running|young|service|box|never|handmade)$/m, r.calls);
  assert.doesNotMatch(r.calls, /rm -[a-z]*v/, "docker rm takes no -v: volumes stay");
  assert.equal(r.status, 0, r.out);
});

test("a one-off whose state cannot be read, or that cannot be removed, fails the run while the others are still swept", () => {
  const rows = [{ id: "bad", running: "false", finished: "30", oneoff: true }, { id: "old", running: "false", finished: "30", oneoff: true }];
  let r = fakeDocker({ containers: rows, failing: ["inspect-bad"] }).run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /container bad could not be inspected or removed/);
  assert.match(r.calls, /^rm old$/m, r.calls);
  r = fakeDocker({ containers: rows, failing: ["rm"] }).run();
  assert.equal(r.status, 1, r.out);
  r = fakeDocker({ containers: rows, failing: ["rm", "relist"] }).run();
  assert.equal(r.status, 1, "a failed removal whose re-list also failed is not read as gone");
});

test("a builder prune that frees nothing and leaves the cache far over the ceiling with reclaimable bytes fails the run", () => {
  assert.equal(fakeDocker({ cache: "104.2GB", reclaimable: "90GB" }).run().status, 1);
  // Cache in use by a build (nothing reclaimable), or within the shared-record headroom (40 + 10 GB), is not a failed prune.
  assert.equal(fakeDocker({ cache: "104.2GB", reclaimable: "0B" }).run().status, 0);
  assert.equal(fakeDocker({ cache: "49GB", reclaimable: "20GB" }).run().status, 0);
  assert.equal(fakeDocker({ cache: "55GB", reclaimable: "20GB" }).run().status, 1);
  // A heavy build day: the prune shrank the cache but it is still over the headroom. It worked; the next run carries on.
  assert.equal(fakeDocker({ cache: "65GB", cacheAfter: "56GB", reclaimable: "30GB" }).run().status, 0);
});

test("a one-off that is restarted between the check and the removal is kept", () => {
  const r = fakeDocker({ containers: [{ id: "racy", running: "false", finished: "30", oneoff: true }], restartedBeforeRm: ["racy"] }).run();
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.calls, /^rm racy$/m, r.calls);
  assert.match(r.out, /racy changed state since it was inspected/);
});

// ops/host-metrics.sh with fake docker/systemctl: the textfile the node-exporter collector reads.
function metrics({ df, timeout, dir = mkdtempSync(join(tmpdir(), "docker-prom-")), env = {} }) {
  const bin = join(dir, "bin");
  const data = join(dir, "data");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(data, "modules/monitoring/textfile"), { recursive: true });
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${join(dir, "calls")}"
${df}\n`);
  writeFileSync(join(bin, "systemctl"), "#!/usr/bin/env bash\nexit 1\n");
  // The real `timeout` with the same arguments, at a fraction of the cap: the behaviour, without a 10 s test.
  if (timeout) writeFileSync(join(bin, "timeout"), `#!/usr/bin/env bash\n[ "$1" = 10 ] || { echo "cap is not 10s: $1" >&2; exit 2; }\nshift 1\nexec /usr/bin/timeout 0.5 "$@"\n`);
  for (const n of ["docker", "systemctl", ...(timeout ? ["timeout"] : [])]) chmodSync(join(bin, n), 0o755);
  const r = execFileSync("bash", [join(repo, "ops/host-metrics.sh")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, AIDENHQ_DATA_DIR: data, AIDENHQ_STATE_DIR: join(dir, "state"), ...env },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const file = join(data, "modules/monitoring/textfile/docker.prom");
  return {
    r, file, dir, body: existsSync(file) ? readFileSync(file, "utf8") : "",
    calls: existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "",
  };
}

const ROWS = [
  `{"Active":"5","Reclaimable":"23.7GB (94%)","Size":"25.15GB","TotalCount":"14","Type":"Images"}`,
  `{"Active":"2","Reclaimable":"86.02kB (0%)","Size":"217.4MB","TotalCount":"4","Type":"Containers"}`,
  `{"Active":"4","Reclaimable":"624MB (21%)","Size":"2.882GB","TotalCount":"6","Type":"Local Volumes"}`,
  `{"Active":"0","Reclaimable":"10.52GB","Size":"10.52GB","TotalCount":"284","Type":"Build Cache"}`,
].join("\n");
const DF = `case "$*" in *"system df"*) cat <<'EOT'\n${ROWS}\nEOT\n;; *) exit 0 ;; esac`;

// A run where docker cannot answer still rewrites the file: collect_ok 0 and no byte count, so the previous run's sizes
// are never served as current and a fresh install still gets a file whose mtime HostMetricsStale reads.
const UNKNOWN = /^aidenhq_docker_collect_ok 0$/m;

test("the superseded-image sweep lists untagged images too (-a), removes the labelled ones the config no longer names, and keeps every config-named one by ID", () => {
  const dir = mkdtempSync(join(tmpdir(), "prune-computer-images-"));
  mkdirSync(join(dir, "ops"));
  mkdirSync(join(dir, "config"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "ops/prune-computer-images.sh"), readFileSync(join(repo, "ops/prune-computer-images.sh")));
  writeFileSync(join(dir, "config/computers.json"), JSON.stringify({ image: "aidenhq/computer:new" }));
  // Each tag resolves to its own ID; `computer:current` is a separate keep tag the sweep adds on its own.
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh
case "$1 $2" in
  "image inspect") case "$5" in
      *computer:new) echo sha256:computer-new ;;
      *computer:current) echo sha256:computer-current ;;
      *) exit 1 ;;
    esac ;;
  "image ls")
    # The fix is -a: without it an untagged image is never listed, so the stub fails the run rather than hiding it.
    case " $* " in *" -a "*) ;; *) echo "image ls without -a" >&2; exit 3 ;; esac
    case "$*" in *until*) echo "invalid filter 'until'" >&2; exit 1 ;; *label=aidenhq.keep=true*)
      # sha256:untagged has NO tag (a build whose tag now points at a newer ID): only the -a listing shows it, and no keep entry names it.
      printf '%s\\n' sha256:computer-new sha256:computer-current sha256:old sha256:untagged sha256:untagged ;;
    esac ;;
  "image rm") echo "rm $4" >> "$CALLS" ;;
esac
`);
  chmodSync(join(dir, "bin/docker"), 0o755);
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const r = spawnSync("bash", [join(dir, "ops/prune-computer-images.sh")], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, CALLS: calls }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  // The config-named ID (and computer:current), tagged or not, is kept: only the superseded and the untagged leftovers go.
  assert.equal(readFileSync(calls, "utf8"), "rm sha256:old\nrm sha256:untagged\n".repeat(3));
});

test("an unresolvable keep tag aborts the sweep before anything is removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "prune-computer-images-"));
  mkdirSync(join(dir, "ops"));
  mkdirSync(join(dir, "config"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "ops/prune-computer-images.sh"), readFileSync(join(repo, "ops/prune-computer-images.sh")));
  writeFileSync(join(dir, "config/computers.json"), JSON.stringify({ image: "aidenhq/computer:new" }));
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh
case "$1 $2" in
  "image inspect") t="$5"; [ "$t" = aidenhq/computer:new ] && { echo sha256:new; exit 0; }; echo "No such image: $t" >&2; exit 1 ;;
  "image ls") echo "sha256:old" ;;
  "image rm") echo "rm $4" >> "$CALLS" ;;
esac
`);
  chmodSync(join(dir, "bin/docker"), 0o755);
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const r = spawnSync("bash", [join(dir, "ops/prune-computer-images.sh")], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, CALLS: calls }, encoding: "utf8" });
  assert.notEqual(r.status, 0, "a keep tag that does not resolve must fail the sweep");
  assert.equal(readFileSync(calls, "utf8"), "", "nothing is removed against an incomplete keep list");
});

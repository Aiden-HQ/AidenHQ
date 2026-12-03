// The host's disk reclaim (ops/units/prune-docker.*, ops/prune-docker-containers.sh, ops/prune-docker-verify.sh,
// ops/apply-config-work.sh) and the Docker disk
// gauge it reports (ops/host-metrics.sh): the timer must prune often enough that the peak between prunes stays under the
// alert line, every prune must happen whatever the ones before it did, the run must still fail when a prune did not do its
// work, only disposable containers that have been STOPPED long enough may go, and the size gauges must come from
// `docker system df` without serving stale numbers (or failing the metrics timer) when Docker cannot answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const timer = readFileSync(join(repo, "ops/units/prune-docker.timer"), "utf8");
const service = readFileSync(join(repo, "ops/units/prune-docker.service"), "utf8");
const script = readFileSync(join(repo, "ops/prune-docker-containers.sh"), "utf8");
const verify = readFileSync(join(repo, "ops/prune-docker-verify.sh"), "utf8");
const apply = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");
// The build cache's ceilings on the stubbed disk below (267 GB): the prune targets 15% = 40 GB, and the verification
// judges 20 GB above that (60 GB) because a soft, unshared-only budget can land over its own target. The shared helper
// computes both, so the boundary cases are the ones the scripts enforce.
const ceilingGb = 40;
const verifyCeilingGb = 60;
const fakeDf = (kb) => `#!/usr/bin/env bash\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x ${kb} 1 1 1%% /\\n'\n`;
// A script's commands, without the comment lines that talk about them.
const commands = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

test("every prune ExecStart is `-`-prefixed, and the last step reports whether they did their work", () => {
  const execs = service.split("\n").filter((l) => l.startsWith("ExecStart="))
    .map((l) => l.slice("ExecStart=".length).trim());
  assert.ok(execs.length >= 4, `the prunes: ${execs.join(" | ")}`);
  // The delegating agent's amend: every prune step independent (`-`), so a failing builder prune never skips the image or
  // container prune; the last step is deliberately unprefixed, so a prune that did nothing at all still fails the unit.
  for (const e of execs.slice(0, -1)) assert.ok(e.startsWith("-"), `not independent, a failing one skips the rest: ${e}`);
  assert.equal(execs.at(-1), "/usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-verify.sh");
  assert.ok(!execs.at(-1).startsWith("-"), "the verification's exit code must reach systemd");
  // A pruning command that hangs must not hold the oneshot until TimeoutStartSec and take the later steps with it: each
  // one has a timeout well under the service's ceiling.
  for (const e of execs.slice(0, -1)) assert.match(e, /^-(\/usr\/bin\/timeout \d+m|\/usr\/bin\/env bash .*\/usr\/bin\/timeout \d+m|\/usr\/bin\/env bash .*\/usr\/bin\/timeout \d+ )/, `no per-command timeout: ${e}`);
  const ceiling = Number(/^TimeoutStartSec=(\d+)min$/m.exec(service)?.[1]);
  const sum = execs.slice(0, -1).map((e) => Number(/(\d+)m\b/.exec(e)?.[1] ?? 0)).reduce((a, b) => a + b, 0);
  assert.ok(ceiling > sum, `TimeoutStartSec ${ceiling}min must exceed the per-command timeouts (${sum}min)`);
  // Both forms cap the cache at the shared ceiling (an unbounded `-a` prune emptied it every four hours). Each goes through
  // the step wrapper so its status is recorded: one failing is expected, both failing is a prune that ran nothing.
  assert.ok(execs.some((e) => e === "-/usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-step.sh builder-buildx /usr/bin/timeout 15m /usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-builder.sh --max-used-space"), `buildx builder prune: ${execs.join(" | ")}`);
  assert.ok(execs.some((e) => e === "-/usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-step.sh builder-classic /usr/bin/timeout 15m /usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-builder.sh --keep-storage"), `classic-builder prune: ${execs.join(" | ")}`);
  // The image and container prunes go through the step wrapper, which records their status for the verification: the `-`
  // keeps a failure from skipping the next step, and the record is how it still fails the unit.
  assert.ok(execs.some((e) => e === "-/usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-step.sh images /usr/bin/timeout 10m /usr/bin/docker image prune -af --filter until=48h --filter label!=aidenhq.keep=true"), `48h image retention kept: ${execs.join(" | ")}`);
  // The container step records its own status: a listing that failed while the daemon was unreachable can recover before
  // the verification's re-listing, and its fresh listing would then read as a clean scan, so its status has to be kept.
  assert.ok(execs.some((e) => e === "-/usr/bin/timeout 5m /usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-containers.sh"), `one-off reclaim: ${execs.join(" | ")}`);
  assert.match(commands(script), /\$state\/containers|"\$state\/containers"/, "the container step records its status for the verification");
  // The cache is snapshotted by its own prefixed step, immediately after the two builder prunes and before the image and
  // container prunes (which take minutes on a large host): a build adding cache while those run does not get into the
  // snapshot.
  assert.ok(execs.slice(0, -1).some((e) => e === "-/usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker-step.sh build-cache /usr/bin/timeout 30 /usr/bin/docker system df --format '{{json .}}'"), `cache snapshot: ${execs.join(" | ")}`);
  const cacheAt = execs.findIndex((e) => /prune-docker-step\.sh build-cache/.test(e));
  const lastBuilder = execs.map((e) => /builder prune|prune-docker-builder/.test(e)).lastIndexOf(true);
  const firstLater = execs.findIndex((e) => /docker image prune|prune-docker-containers\.sh/.test(e));
  assert.ok(cacheAt === lastBuilder + 1, `the snapshot must directly follow the builder prunes: ${execs.join(" | ")}`);
  assert.ok(cacheAt < firstLater, `the snapshot must precede the image and container prunes: ${execs.join(" | ")}`);
  assert.match(service, /^Environment=AIDENHQ_DIR=/m);
  assert.match(service, /^EnvironmentFile=-%h\/\.config\/aidenhq-prune-docker\.env$/m, "the applied checkout wins over the one setup recorded");
  // Enabling is not starting: on a fresh host a prune run can fail (a cold `docker system df` past its cap) and must not
  // make the install fail, so setup enables the timer (and the service, for boot) without `--now` on the service.
  const setup = readFileSync(join(repo, "ops/setup.sh"), "utf8");
  const now = /systemctl --user enable --now ([^\n]*)/.exec(setup)?.[1] ?? "";
  assert.ok(!/prune-docker\.service/.test(now), `setup starts prune-docker.service synchronously: ${now}`);
  assert.match(setup, /systemctl --user enable --now [^\n]*prune-docker\.timer/);
  assert.match(setup, /systemctl --user enable prune-docker\.service$/m);
  // No volume or data deletion: the unit never takes --volumes or prunes volumes.
  assert.doesNotMatch(service, /system prune|--volumes|volume prune/);
});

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

test("the container step removes only one-offs stopped over a day, and the verification is what fails the unit", () => {
  assert.ok(existsSync(join(repo, "ops/prune-docker-containers.sh")));
  assert.ok(statSync(join(repo, "ops/prune-docker-containers.sh")).mode & 0o100, "executable");
  assert.ok(statSync(join(repo, "ops/prune-docker-verify.sh")).mode & 0o100, "executable");
  // Stopped time, not created time: `container prune --filter until=` filters on creation (moby daemon/prune.go) and would
  // delete a compose service an apply's generation snapshot had just stopped.
  assert.match(script, /ps -aq\b/);
  assert.match(script, /State\.FinishedAt/, "stopped time, not created time");
  assert.match(script, /com\.docker\.compose\.service/, "a compose service an apply stopped is never a candidate");
  assert.match(script, /aidenhq\.computer/, "nor a computer box");
  assert.match(script, /86400/);
  assert.doesNotMatch(commands(script), /container prune|--filter until=24h/, "container prune filters on created time, which can delete a stopped service");
  // No volume or data deletion: no -v, no volume prune, no system prune, and app-warehouse_pgdata is never named. The
  // comments say so in words, so the commands are what this reads.
  assert.doesNotMatch(commands(script), /rm -[a-z]*v|--volumes|volume prune|system prune|app-warehouse_pgdata/);
  // The verification checks the three ways the reclaim can silently not happen: the daemon, the build-cache ceiling, and
  // a one-off stopped over a day that is still there.
  assert.match(verify, /docker|"\$DOCKER" info/, "the daemon must answer");
  assert.match(verify, /Build Cache/);
  // The ceiling is a backstop for a prune that did nothing, not the 20 GB the builder prune aims at: the fleet's normal
  // reclaimable cache sits on the 20 GB line and peaked at 29.9 GB, so judging it at 20 GB failed every ordinary run.
  assert.match(verify, /build-cache\.sh/, "the ceiling comes from the shared helper");
  assert.match(verify, /State\.FinishedAt/);
  // The image prune runs once, in its `-`-prefixed step, and the verification reads the status the step wrapper recorded:
  // running the same 48 h prune a second time doubles the work on a large host.
  assert.doesNotMatch(commands(verify), /"\$DOCKER" image prune|docker image prune/, "verify must not run a second image prune");
  assert.match(verify, /prune-docker-step|step_status/);
  assert.match(verify, /exit 1/);
  assert.doesNotMatch(commands(verify), /rm -[a-z]*v|--volumes|volume prune|system prune|app-warehouse_pgdata/);
});

test("the apply-time prunes are independent too, and keep the same retention", () => {
  const lines = apply.split("\n").filter((l) => /^\s*(timeout (-k \S+ )?\d+m )?(docker (builder|image|container) prune|bash ops\/prune-docker-containers\.sh)/.test(l));
  assert.ok(lines.length >= 4, lines.join("\n"));
  for (const l of lines) assert.match(l, /\|\| true$/, `a failing one must not skip the rest: ${l}`);
  // `|| true` only helps when the command exits: bound each one so a daemon that stops answering cannot hold the apply,
  // after services restarted and before the new product is recorded.
  for (const l of lines) assert.match(l, /^\s*timeout (-k \S+ )?\d+m /, `unbounded apply-time prune: ${l}`);
  // timeout's SIGTERM can be ignored by a stuck buildx child: `-k` is the hard deadline that guarantees the step ends and
  // the steps after it (and the applied marker) are still reached.
  for (const l of lines) assert.match(l, /^\s*timeout -k \S+ \d+m /, `soft-only deadline on apply-time prune: ${l}`);
  assert.ok(lines.some((l) => /docker builder prune -f --max-used-space "\$\{cache_gb\}GB"/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /docker builder prune -f --keep-storage "\$\{cache_gb\}GB"/.test(l)), lines.join("\n"));
  assert.match(apply, /aidenhq_build_cache_ceiling_gb/, "the apply caps at the shared ceiling");
  assert.ok(lines.some((l) => /docker image prune -af --filter until=48h --filter label!=aidenhq\.keep=true\b/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /bash ops\/prune-docker-containers\.sh\b/.test(l)), lines.join("\n"));
  assert.doesNotMatch(apply, /^\s*docker (system|volume) prune.*--volumes/m);
});

// ops/prune-docker-containers.sh and ops/prune-docker-verify.sh against a fake docker: what the container step does, and
// what the verification makes of the host afterwards.
function fakeDocker({
  containers = [], cache = "10.52GB", daemonUp = true, cacheRow = true, imagePruneFails = false,
  uninspectable = [], vanishOnRm = [], vanishOnInspect = [], relistFails = false, systemDfFails = false,
  restartedBeforeRm = [], reclaimable = "", sizeMissing = false, labelListFails = false, diskKb = 260_742_188,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "prune-docker-"));
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  mkdirSync(bin);
  writeFileSync(calls, "");
  // One row per container: id|running|hours-stopped (`never` for the zero time a container created and never started has)
  // |compose service|computer label|`labelled` when it carries the opt-in aidenhq.oneoff=1. `ps -aq --filter label=` lists
  // only the labelled ones.
  const rows = containers.map((c) => `${c.id}|${c.running}|${c.finished}|${c.service ?? ""}|${c.computer ?? ""}|${c.oneoff ? "labelled" : ""}`).join("\n");
  const rowsFile = join(dir, "rows");
  writeFileSync(rowsFile, rows + "\n");
  const seenFile = join(dir, "seen");
  writeFileSync(seenFile, "");
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
rows_file="${rowsFile}"
seen_file="${seenFile}"
printf '%s\\n' "$*" >> "${calls}"
case "$1 $2" in
  # \`docker info\` has no positional operand: match it on its whole line, before "$1 $2" ("info ").
  "info -f") echo /var/lib/docker; exit ${daemonUp ? 0 : 1} ;;
  "info ") exit ${daemonUp ? 0 : 1} ;;
  "info") exit ${daemonUp ? 0 : 1} ;;
  "ps -aq")
    case "$*" in
      *"label="*)
        ${labelListFails ? `[ "\${PRUNE_LABEL_FAIL:-0}" = 1 ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }` : ""}
        grep 'labelled$' "\${rows_file}" | cut -d'|' -f1 ;;
      ${relistFails ? `*) [ "\${PRUNE_RELIST_FAIL:-0}" = 1 ] || exit 0; echo "Cannot connect to the Docker daemon" >&2; exit 1 ;;` : ""}
      *) cut -d'|' -f1 "\${rows_file}" ;;
    esac
    exit 0 ;;
  "inspect -f")
    id="\${@: -1}"
    case " ${vanishOnInspect.join(" ")} " in
      *" $id "*)
        # Gone between the listing and its inspect (its own --rm): there is nothing left to check or reclaim.
        grep -v "^$id|" "\${rows_file}" > "\${rows_file}.tmp"; mv "\${rows_file}.tmp" "\${rows_file}"
        echo "Error: No such container: $id" >&2; exit 1 ;;
    esac
    case " ${uninspectable.join(" ")} " in
      *" $id "*) echo "Error response from daemon: container $id is not running" >&2; exit 1 ;;
    esac
    # The second read of a container that was restarted mid-run: it is running again, exactly the race the step must not
    # delete through.
    case " ${restartedBeforeRm.join(" ")} " in
      *" $id "*)
        if grep -qx "$id" "\${seen_file}"; then printf 'true|0001-01-01T00:00:00Z||\n'; exit 0; fi
        printf '%s\\n' "$id" >> "\${seen_file}" ;;
    esac
    while IFS='|' read -r cid running hours service computer oneoff; do
      [ "$cid" = "$id" ] || continue
      case "$hours" in
        never) finished=0001-01-01T00:00:00Z ;;
        *) finished="$(date -u -d "-$hours hours" +%Y-%m-%dT%H:%M:%S.%NZ)" ;;
      esac
      printf '%s|%s|%s|%s\\n' "$running" "$finished" "$service" "$computer"
      exit 0
    done < "\${rows_file}"
    exit 1 ;;
  "rm "*|"rm")
    id="\${@: -1}"
    case " ${vanishOnRm.join(" ")} " in
      *" $id "*)
        # It went between the listing and the removal (its own --rm): the daemon's rm then fails, nothing is left.
        grep -v "^$id|" "\${rows_file}" > "\${rows_file}.tmp"; mv "\${rows_file}.tmp" "\${rows_file}"
        echo "Error: No such container: $id" >&2; exit 1 ;;
    esac
    exit 0 ;;
  "system df")
    ${systemDfFails ? `echo "Cannot connect to the Docker daemon" >&2; exit 1 ;;` : ""}
    ${cacheRow
      ? `printf '{"Size":"%s","Reclaimable":"%s","Type":"Build Cache"}\\n' "${sizeMissing ? "" : cache}" "${reclaimable}"`
      : `printf '{"Size":"25.15GB","Type":"Images"}\\n'`}
    exit 0 ;;
  "image prune") exit ${imagePruneFails ? 1 : 0} ;;
esac
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(bin, "df"), fakeDf(diskKb));
  chmodSync(join(bin, "df"), 0o755);
  return {
    bin,
    calls: () => readFileSync(calls, "utf8"),
    run: (script, extraEnv = {}, ...args) => {
      const r = spawnSync("bash", [join(repo, script), ...args], { env: { PATH: "/usr/bin:/bin", DOCKER: join(bin, "docker"), DF: join(bin, "df"), ...extraEnv }, encoding: "utf8" });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(calls, "utf8") };
    },
  };
}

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
  const r = d.run("ops/prune-docker-containers.sh");
  assert.match(r.calls, /^rm old$/m, r.calls);
  // A composposed service may be one an apply's generation snapshot stopped a moment ago, and a computer box has its own
  // lifecycle: neither is a one-off. A container created and never started has no stopped time to measure the day
  // against, so the retention rule gives no reason to remove it.
  assert.doesNotMatch(r.calls, /^rm (running|young|service|box|never)$/m, r.calls);
  // Removal needs the container to say it is disposable: a hand-started one is never a candidate, however long it has been
  // there. The listing asks the daemon for the label, so it does not even read them.
  assert.doesNotMatch(r.calls, /^rm handmade$/m, r.calls);
  assert.match(r.calls, /^ps -aq --filter label=aidenhq\.oneoff=1/m, r.calls);
  assert.match(r.out, /never: never started, kept/, r.out);
  assert.doesNotMatch(r.calls, /rm -[a-z]*v/, "docker rm takes no -v: volumes stay");
  assert.equal(r.status, 0, r.out);
});

test("a one-off that is restarted between the check and the removal is kept", () => {
  // The first inspect says it has been stopped for 30 h, so it is eligible; the re-check immediately before `docker rm`
  // sees it running again (another process restarted it). Removing it then would delete a live container's layer.
  const d = fakeDocker({
    containers: [{ id: "racy", running: "false", finished: "30", oneoff: true }],
    restartedBeforeRm: ["racy"],
  });
  const r = d.run("ops/prune-docker-containers.sh");
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.calls, /^rm racy$/m, r.calls);
  assert.match(r.out, /racy: changed state since it was inspected/);
});

test("the verification fails the unit when the daemon is down, the cache is over the ceiling, or a one-off was left", () => {
  // Clean: the unit reads success.
  let d = fakeDocker({ cache: "10.52GB" });
  let r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /verified/);
  // The daemon does not answer: every prune above was a no-op, and the unit must not read clean.
  d = fakeDocker({ daemonUp: false });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /daemon does not answer/);
  // Neither builder flag form capped the cache and there is still reclaimable data: the ceiling is the backstop for a
  // prune that did nothing at all.
  d = fakeDocker({ cache: "104.2GB", reclaimable: "90GB" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /still reclaimable after the prune/);
  // Over the ceiling with nothing reclaimable: a concurrent build holds that cache in use, the prune did all it could,
  // and the unit must not read as a failed prune.
  d = fakeDocker({ cache: "104.2GB", reclaimable: "0B" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /nothing is reclaimable/);
  // Over the ceiling with a little reclaimable cache left: that is cache a prune could have freed, not cache in use, so
  // it fails. Only an exact zero is the in-use exception; a silent tolerance would hide a partly failed prune.
  d = fakeDocker({ cache: `${verifyCeilingGb + 2}GB`, reclaimable: "800MB" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /still reclaimable after the prune/);
  // A Build Cache row with no size is not an absent row: Docker says something is cached and how big it is cannot be
  // read, so the ceiling cannot be confirmed and the unit fails.
  d = fakeDocker({ sizeMissing: true });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Build Cache row with no readable size/);
  // The tolerance on the ceiling is the precision Docker printed the size with, not a fixed gigabyte: exactly the ceiling
  // (one decimal) can be half a display step over it, so it passes; one tenth over cannot be at or under it however it
  // was rounded, so it fails.
  d = fakeDocker({ cache: `${verifyCeilingGb}.0GB`, reclaimable: "0B" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 0, r.out);
  d = fakeDocker({ cache: `${verifyCeilingGb}.1GB`, reclaimable: "2GB" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /still reclaimable after the prune/);
  d = fakeDocker({ cache: `${verifyCeilingGb}.01GB`, reclaimable: "1GB" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  // A whole-unit size has a wider display step, and it is still only half of that unit: the ceiling in whole GB is
  // within it, one GB over is not.
  d = fakeDocker({ cache: `${verifyCeilingGb}GB`, reclaimable: "0B" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 0, r.out);
  d = fakeDocker({ cache: `${verifyCeilingGb + 1}GB`, reclaimable: "1GB" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  // Over the ceiling with an unreadable reclaimable size: the ceiling cannot be confirmed either way.
  d = fakeDocker({ cache: "104.2GB", reclaimable: "" });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /reclaimable size .* is unreadable/);
  // A one-off stopped over a day ago is still there: the container step did not do its work.
  d = fakeDocker({ containers: [{ id: "left", running: "false", finished: "30", oneoff: true }] });
  r = d.run("ops/prune-docker-verify.sh");
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /container left is a one-off stopped over a day ago and still there/);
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

test("the step wrapper runs the prune once and records its status for the verification", () => {
  const state = mkdtempSync(join(tmpdir(), "prune-step-"));
  const step = join(repo, "ops/prune-docker-step.sh");
  let r = spawnSync("bash", [step, "images", "bash", "-c", "exit 0"], { env: { PATH: "/usr/bin:/bin", AIDENHQ_STATE_DIR: state, INVOCATION_ID: "inv-a" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(state, "prune-docker/images"), "utf8").trim(), "inv-a 0");
  r = spawnSync("bash", [step, "images", "bash", "-c", "exit 7"], { env: { PATH: "/usr/bin:/bin", AIDENHQ_STATE_DIR: state, INVOCATION_ID: "inv-b" }, encoding: "utf8" });
  assert.equal(r.status, 7, "the step's own status still reaches the prefixed ExecStart");
  assert.equal(readFileSync(join(state, "prune-docker/images"), "utf8").trim(), "inv-b 7");
});

test("both image prunes skip the computer images, which the browser Dockerfile labels and every other computer image inherits", () => {
  const keep = "--filter label!=aidenhq.keep=true";
  for (const [name, text] of [["unit", service], ["apply", apply]]) {
    const prunes = text.split("\n").filter((l) => /docker image prune/.test(l) && !/^\s*#/.test(l));
    assert.ok(prunes.length >= 1, `${name}: no image prune`);
    for (const l of prunes) assert.ok(l.includes(keep), `${name}: image prune without the keep filter: ${l}`);
  }
  assert.match(readFileSync(join(repo, "services/computer/images/browser/Dockerfile"), "utf8"), /^LABEL aidenhq\.keep=true$/m);
  // Labelled images are never pruned, so an apply removes the superseded ones itself, once its generation is good.
  assert.match(apply, /retireUnits\n(    [^\n]*\n)*?    timeout -k 30s 5m bash ops\/prune-computer-images\.sh "\$GEN_DIR\/local-builds" \|\| true/);
  // The computer-image sweep still runs on the good path, before the shared reclaim that replaced the switch's own prunes.
  assert.match(apply, /prune-computer-images\.sh "\$GEN_DIR\/local-builds" \|\| true\n(    [^\n]*\n)*?    reclaimAfterApply/, "the sweep precedes the shared reclaim");
  assert.doesNotMatch(service, /prune-computer-images/);
});

test("the superseded-image sweep lists untagged images too (-a), removes the labelled ones the config no longer names, and keeps every config-named one by ID", () => {
  const dir = mkdtempSync(join(tmpdir(), "prune-computer-images-"));
  mkdirSync(join(dir, "ops"));
  mkdirSync(join(dir, "config"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "ops/prune-computer-images.sh"), readFileSync(join(repo, "ops/prune-computer-images.sh")));
  writeFileSync(join(dir, "config/computers.json"), JSON.stringify({ images: { browser: "aidenhq/computer-browser:new", "agent-base": "aidenhq/computer-agent-base:new" } }));
  // Each tag resolves to its own ID; `browser:current` is a separate keep tag the sweep adds on its own.
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh
case "$1 $2" in
  "image inspect") case "$5" in
      *computer-browser:new) echo sha256:browser-new ;;
      *computer-browser:current) echo sha256:browser-current ;;
      *computer-agent-base:new) echo sha256:agent-new ;;
      *) exit 1 ;;
    esac ;;
  "image ls")
    # The fix is -a: without it an untagged image is never listed, so the stub fails the run rather than hiding it.
    case " $* " in *" -a "*) ;; *) echo "image ls without -a" >&2; exit 3 ;; esac
    case "$*" in *until*) echo "invalid filter 'until'" >&2; exit 1 ;; *label=aidenhq.keep=true*)
      # sha256:untagged has NO tag (a build whose tag now points at a newer ID): only the -a listing shows it, and no keep entry names it.
      printf '%s\\n' sha256:browser-new sha256:browser-current sha256:agent-new sha256:old sha256:untagged sha256:untagged ;;
    esac ;;
  "image rm") echo "rm $4" >> "$CALLS" ;;
esac
`);
  chmodSync(join(dir, "bin/docker"), 0o755);
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const r = spawnSync("bash", [join(dir, "ops/prune-computer-images.sh")], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, CALLS: calls }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  // Every config-named ID (and browser:current), tagged or not, is kept: only the superseded and the untagged leftovers go.
  assert.equal(readFileSync(calls, "utf8"), "rm sha256:old\nrm sha256:untagged\n".repeat(3));
});

test("an unresolvable keep tag aborts the sweep before anything is removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "prune-computer-images-"));
  mkdirSync(join(dir, "ops"));
  mkdirSync(join(dir, "config"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "ops/prune-computer-images.sh"), readFileSync(join(repo, "ops/prune-computer-images.sh")));
  writeFileSync(join(dir, "config/computers.json"), JSON.stringify({ images: { browser: "aidenhq/computer-browser:new" } }));
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh
case "$1 $2" in
  "image inspect") t="$5"; [ "$t" = aidenhq/computer-browser:new ] && { echo sha256:new; exit 0; }; echo "No such image: $t" >&2; exit 1 ;;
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

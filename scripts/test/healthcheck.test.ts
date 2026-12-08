// scripts/healthcheck.sh against fake `systemctl`, `curl` and `docker`: the host-metrics and security-sbom checks (the
// unit's ExecStart must name the applied checkout's ops/<name>.sh, read the way systemd resolves it) and the sign-in checks
// for a connection whose /healthz says it is unconfigured (a skip) or signed out (a FAIL printing the detail, apostrophes
// and all).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NODE_DIR } from "./node-dir.ts";
import { fileURLToPath } from "node:url";


const NOT_LINUX = process.platform !== "linux" && "compares realpaths; macOS temp dirs sit behind the /var -> /private/var symlink";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * A checkout with the real healthcheck.sh and the given timers' ops/<name>.sh scripts, a module catalog, and a fake
 * systemctl serving the named service's ExecStart. `healthz` maps a service's port to its /healthz body (a fake curl
 * serves it; every other request fails).
 */
function checkout({ modules = true, timer = true, healthz = {}, upstreams = [] as string[], name = "host-metrics", service = "aidenhq-host-metrics.service", timerUnit = "aidenhq-host-metrics.timer" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "healthcheck-"));
  for (const d of ["scripts", "ops", "bin", "config", "home/.config/systemd/user", "healthz"]) mkdirSync(join(dir, d), { recursive: true });
  copyFileSync(join(here, "../healthcheck.sh"), join(dir, "scripts/healthcheck.sh"));
  writeFileSync(join(dir, `ops/${name}.sh`), "#!/usr/bin/env bash\n");
  writeFileSync(join(dir, "config/modules.json"), JSON.stringify([{ name: "monitoring", enabled: modules }, { name: "security", enabled: modules }]) + "\n");
  if (timer) writeFileSync(join(dir, "home/.config/systemd/user", timerUnit), "[Timer]\n");
  writeFileSync(join(dir, "execstart"), "");
  for (const [port, body] of Object.entries(healthz)) writeFileSync(join(dir, `healthz/${port}`), body);
  // The connector's connections (config/kernel/connections.json entries with a `remote`), served by one connector container answering on 127.0.0.1:8080.
  mkdirSync(join(dir, "config/kernel"), { recursive: true });
  writeFileSync(join(dir, "config/kernel/connections.json"), JSON.stringify(Object.fromEntries(upstreams.map((c) => [c, { remote: {} }]))));
  writeFileSync(join(dir, "connector"), upstreams.length ? "up\n" : "");
  writeFileSync(join(dir, "bin/systemctl"), `#!/usr/bin/env bash
case "$*" in
  *"show ${service}"*) cat "$EXECSTART" ;;
  *) exit 1 ;;
esac
`);
  // /healthz serves HEALTHZ/<port>. /auth/sign-in serves SIGNIN's first line as its status and Location (`200`, or
  // `303 <url>`), then the body; POST /v1/health/reach serves REACH's verdict for its module/service (ok unless named).
  // A `-w` format is appended after the body, as curl does, and `-f` exits 22 on a non-2xx.
  writeFileSync(join(dir, "signin"), "200\n<html><h1>Sign in</h1></html>\n");
  writeFileSync(join(dir, "bin/curl"), `#!/usr/bin/env bash
url=""; fmt=""; devnull=""; failon=""; port=""; data=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) [ "$2" = /dev/null ] && devnull=1; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    -f) failon=1; shift ;;
    -d) data="$2"; shift 2 ;;
    http://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */v1/health/reach)
    mod="$(printf '%s' "$data" | sed -n 's/.*"module":"\\([^"]*\\)".*/\\1/p')"
    service="$(printf '%s' "$data" | sed -n 's/.*"service":"\\([^"]*\\)".*/\\1/p')"
    hosts="$(printf '%s' "$data" | sed -n 's/.*"hosts":\\[\\(.*\\)\\].*/\\1/p')"
    [ -n "$HOSTS" ] && printf '%s|%s\\n' "$mod/$service" "$hosts" >> "$HOSTS"
    verdict=""; [ -f "$REACH" ] && verdict="$(sed -n "s|^$mod/$service=||p" "$REACH" | head -1)"
    case "$verdict" in
      fail*) body="{\"ok\":false,\"error\":\"\${verdict#fail:}\"}";;
      old*) body='{"error":"no such route"}'; code=404 ;;
      *) body='{"ok":true,"status":200}';;
    esac
    : "\${code:=200}" ;;
  */healthz) port="\${url#http://*:}"; port="\${port%%/*}"; [ -f "$HEALTHZ/$port" ] || exit 7; body="$(cat "$HEALTHZ/$port")"; code=200; loc="" ;;
  */auth/sign-in)
    [ -f "$SIGNIN" ] || exit 7
    code="$(head -1 "$SIGNIN" | cut -d' ' -f1)"; loc="$(head -1 "$SIGNIN" | cut -s -d' ' -f2-)"; body="$(tail -n +2 "$SIGNIN")"
    ;;
  *) exit 7 ;;
esac
case "$code" in 2??) ;; *) [ -z "$failon" ] || exit 22 ;; esac
[ -n "$devnull" ] || printf '%s\n' "$body"
[ -n "$fmt" ] && printf '%b' "$(printf '%s' "$fmt" | sed "s|%{http_code}|$code|; s|%{redirect_url}|$loc|")"
exit 0
`);
  // `docker compose config` serves the module model in MODULES (absent: none), and `docker inspect` the state a service's
  // container reports in STATE (`<service>=<running> <health>`), so the module-service probe can be exercised without Docker.
  writeFileSync(join(dir, "state"), "");
  writeFileSync(join(dir, "modules.json"), "");
  writeFileSync(join(dir, "reach"), "");
  writeFileSync(join(dir, "bin/docker"), `#!/usr/bin/env bash
if [ "$1" = compose ]; then
  [ -f "$MODULES" ] && { cat "$MODULES"; exit 0; }
  exit 1
fi
if [ "$1" = ps ] && printf '%s\n' "$@" | grep -qx 'label=aidenhq.module=connections'; then
  sed 's/^/up-/' "$CONNECTOR"; exit 0
fi
if [ "$1" = inspect ] && [ "\${2#up-}" != "$2" ]; then
  echo "127.0.0.1"
  exit 0
fi
if [ "$1" = ps ]; then
  label=""; mod=""; running=""; for a in "$@"; do
    case "$a" in
      label=aidenhq.service=*) label="\${a#label=aidenhq.service=}";;
      label=aidenhq.module=*) mod="\${a#label=aidenhq.module=}";;
      -q) ;;
      *) [ "$a" = "-aq" ] && running="\${a%-aq}" ;;
    esac
  done
  # A state line may name <module>/<service> when two modules declare the same service name (absent: the service alone).
  state=""; [ -n "$mod" ] && state="$(sed -n "s|^$mod/$label=||p" "$STATE" 2>/dev/null | head -1)"
  [ -n "$state" ] || state="$(sed -n "s|^$label=||p" "$STATE" 2>/dev/null | head -1)"
  [ -n "$state" ] || exit 0
  id="id-\${mod:+$mod/}$label"
  case "$state" in running*) echo "$id" ;; *) [ -n "$running" ] || echo "$id" ;; esac
  exit 0
fi
if [ "$1" = inspect ]; then
  svc="\${4#id-}"; state="$(sed -n "s|^$svc=||p" "$STATE" 2>/dev/null | head -1)"
  [ -n "$state" ] || { svc="\${svc##*/}"; state="$(sed -n "s|^$svc=||p" "$STATE" 2>/dev/null | head -1)"; }
  printf '%s\n' "$state"
  exit 0
fi
exit 0
`);
  for (const f of ["systemctl", "curl", "docker"]) chmodSync(join(dir, "bin", f), 0o755);
  return dir;
}

function run(dir) {
  return new Promise((resolve) => {
    execFile("bash", [join(dir, "scripts/healthcheck.sh")], {
      cwd: dir,
      env: { ...process.env, PATH: `${join(dir, "bin")}:${NODE_DIR}:/usr/bin:/bin`, HOME: join(dir, "home"), EXECSTART: join(dir, "execstart"), AIDENHQ_SECRETS_DIR: join(dir, "secrets"), HEALTHZ: join(dir, "healthz"), MODULES: join(dir, "modules.json"), STATE: join(dir, "state"), CONNECTOR: join(dir, "connector"), SIGNIN: join(dir, "signin"), REACH: join(dir, "reach"), HOSTS: join(dir, "hosts") },
    }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, out: `${stdout}${stderr}` }));
  });
}

const execStart = (script, path = "/usr/bin/env") => `{ path=${path} ; argv[]=/usr/bin/env bash ${script} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;

test("the host-metrics check passes when the unit runs this checkout's script", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "execstart"), execStart(join(dir, "ops/host-metrics.sh")) + "\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    host metrics timer runs the applied checkout$/m, r.out);
});

// prune-docker.service runs one script; the check must read the one in the applied checkout, whatever the checkout file says.
const pruneExecStart = (script) => `{ path=/usr/bin/env ; argv[]=/usr/bin/env bash ${script} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n`;

test("the docker prune check fails when the unit runs another checkout's script, naming both paths", { skip: NOT_LINUX }, async () => {
  const dir = checkout({ name: "prune-docker", service: "prune-docker.service", timerUnit: "prune-docker.timer" });
  const other = join(dir, "old-checkout/ops/prune-docker.sh");
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, "#!/usr/bin/env bash\n");
  // No per-apply file yet: ~/.config/aidenhq-checkout.env's checkout is what the unit resolves to.
  writeFileSync(join(dir, "home/.config/aidenhq-checkout.env"), `AIDENHQ_DIR=${join(dir, "old-checkout")}\n`);
  writeFileSync(join(dir, "execstart"), pruneExecStart("${AIDENHQ_DIR}/ops/prune-docker.sh"));
  const r = await run(dir);
  const line = r.out.split("\n").find((l) => l.includes("docker prune timer")) ?? "";
  assert.match(line, /^  FAIL  docker prune timer runs the applied checkout's prune script/, r.out);
  assert.ok(line.includes(join(realpathSync(dir), "old-checkout/ops/prune-docker.sh")), line);
  assert.ok(line.includes(join(realpathSync(dir), "ops/prune-docker.sh")), line);
});

test("the docker prune check passes when the unit runs this checkout, through the apply's per-unit file", async () => {
  const dir = checkout({ name: "prune-docker", service: "prune-docker.service", timerUnit: "prune-docker.timer" });
  writeFileSync(join(dir, "home/.config/aidenhq-checkout.env"), `AIDENHQ_DIR=${join(dir, "old-checkout")}\n`);
  writeFileSync(join(dir, "home/.config/aidenhq-prune-docker.env"), `AIDENHQ_DIR=${dir}\n`);
  writeFileSync(join(dir, "execstart"), pruneExecStart("${AIDENHQ_DIR}/ops/prune-docker.sh"));
  const r = await run(dir);
  assert.match(r.out, /^  ok    docker prune timer runs the applied checkout's prune script$/m, r.out);
});

const services = [
  { port: "8080", name: "glean", label: "Glean", check: "glean sign-in", upstreams: ["glean"] },
  { port: "8087", name: "grafana", label: "Grafana", check: "grafana sign-in" },
  { port: "8088", name: "clickhouse", label: "ClickHouse", check: "clickhouse sign-in" },
];

test("a set-up connection whose sign-in failed fails with its detail, apostrophes and all", async () => {
  for (const s of services) {
    const detail = `${s.label} sign-in expired: it's no longer valid (Reconnect on the board)`;
    const dir = checkout({ healthz: { [s.port]: JSON.stringify({ ok: false, state: "expired", detail }) }, upstreams: s.upstreams ?? [] });
    const r = await run(dir);
    const line = r.out.split("\n").find((l) => l.startsWith(`  FAIL  ${s.check}  `));
    assert.ok(line, r.out);
    assert.ok(line.includes(detail), line);
    assert.doesNotMatch(r.out, /Syntax error/, r.out);
    // The helper returns nonzero rather than exiting, so `check` records the FAIL and the run finishes.
    assert.match(r.out, /check\(s\) failed\.$/m, r.out);
  }
});


test("an ops-mcp health body names a failing vault check", async () => {
  const dir = checkout({ healthz: { 8080: JSON.stringify({ ok: false, detail: "vault_writable: not writable: Meetings", checks: { sqlite_writable: { ok: true }, transcripts_readable: { ok: true }, vault_available: { ok: false }, vault_writable: { ok: false }, paperclip_api: { ok: true } } }) } });
  writeFileSync(join(dir, "config/modules.json"), JSON.stringify([{ name: "meetings", enabled: true }]) + "\n");
  const r = await run(dir);
  assert.match(r.out, /^  FAIL  ops-mcp vault_available/m, r.out);
  assert.match(r.out, /^  FAIL  ops-mcp vault_writable/m, r.out);
});

test("an ops-mcp vault that is not configured is skipped, never a failed check", async () => {
  // A blank VAULT_FOLDERS install upgrades from an image whose own /vault read as available: its vault checks must not
  // turn a baseline ok into a FAIL, which the apply takes for a regression and rolls back.
  const dir = checkout({ healthz: { 8080: JSON.stringify({ ok: false, state: "missing", detail: "vault not configured (set VAULT_DIR and VAULT_FOLDERS in .env); vault_available: not usable: Meetings; vault_writable: not writable: Meetings", checks: { sqlite_writable: { ok: true }, transcripts_readable: { ok: true }, vault_available: { ok: false }, vault_writable: { ok: false }, paperclip_api: { ok: true } } }) } });
  writeFileSync(join(dir, "config/modules.json"), JSON.stringify([{ name: "meetings", enabled: true }]) + "\n");
  const r = await run(dir);
  assert.match(r.out, /^  skip  ops-mcp vault_available/m, r.out);
  assert.match(r.out, /^  skip  ops-mcp vault_writable/m, r.out);
  assert.doesNotMatch(r.out, /^  FAIL  ops-mcp vault/m, r.out);
});

// The module-service probe: a module turned on must not land "container up, nobody knows if it answers". The
// model is `docker compose config`'s (MODULES), reachability is the kernel resolver's, the verdict Docker's own
// HEALTHCHECK (STATE), and an `on_demand` service (a profile) is not a service the host runs.
const moduleModel = (entries) => JSON.stringify({ services: Object.fromEntries(entries.map(([label, mod, extra = {}]) => [
  `${mod}-${label}`, { image: `${mod}-${label}:local`, expose: ["8080"], labels: { "aidenhq.module": mod, "aidenhq.service": label }, healthcheck: { test: ["CMD", "node", "-e", "x"] }, ...extra },
])) }) + "\n";

test("a module service whose container is running and healthy passes", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["ssh", "server-manager"]]));
  writeFileSync(join(dir, "state"), "ssh=running healthy\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    module service server-manager\/ssh$/m, r.out);
  assert.doesNotMatch(r.out, /^  FAIL  module service/m, r.out);
});

test("a module service is proven at the hostname its connection caches", async () => {
  const dir = checkout();
  // The compiled connection's URL hostname is the resolver key a call caches; the compose key is a separate entry.
  writeFileSync(join(dir, "config/kernel/connections.json"), JSON.stringify({ paperclip_tasks: { url: "http://tasks-mcp:8080/mcp" } }) + "\n");
  writeFileSync(join(dir, "modules.json"), moduleModel([["tasks-mcp", "tasks"]]));
  writeFileSync(join(dir, "state"), "tasks/tasks-mcp=running healthy\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    module service tasks\/tasks-mcp$/m, r.out);
  assert.match(readFileSync(join(dir, "hosts"), "utf8"), /^tasks\/tasks-mcp\|"tasks-mcp"$/m, "the probe names the connection's hostname, not the compose key");
});

test("a service already named for its module keeps the compiler's compose key", async () => {
  const dir = checkout();
  // composeKey(`primer`, `primer-server`) is `primer-server`, not `primer-primer-server`: the real container.
  writeFileSync(join(dir, "modules.json"), moduleModel([["primer-server", "primer"]]));
  writeFileSync(join(dir, "state"), "primer/primer-server=running healthy\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    module service primer\/primer-server$/m, r.out);
  assert.match(readFileSync(join(dir, "hosts"), "utf8"), /^primer\/primer-server\|"primer-server"$/m, "the probe names the real compose key");
});

test("two modules that each declare a service named api are two checks, never one", async () => {
  // The check's name is <module>/<service>: a baseline line for one module's `api` must not excuse the other's 
  // review). One healthy and one unhealthy, in one model, prints one ok and one FAIL.
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["api", "alpha"], ["api", "beta"]]));
  writeFileSync(join(dir, "state"), "alpha/api=running healthy\nbeta/api=running unhealthy\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    module service alpha\/api$/m, r.out);
  assert.match(r.out, /^  FAIL  module service beta\/api  running unhealthy$/m, r.out);
});

test("a module service whose container is unhealthy fails, naming it and its module", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["ssh", "server-manager"]]));
  writeFileSync(join(dir, "state"), "ssh=running unhealthy\n");
  const r = await run(dir);
  assert.match(r.out, /^  FAIL  module service server-manager\/ssh  running unhealthy$/m, r.out);
  assert.match(r.out, /check\(s\) failed\.$/m, r.out);
});

test("a module service with no container at all fails: an enabled module's service that never started is not 'up'", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["server-manager-ssh", "server-manager"]]));
  const r = await run(dir);
  assert.match(r.out, /^  FAIL  module service server-manager\/server-manager-ssh  no container$/m, r.out);
});

test("a module service whose image declares no health check is still proven addressable", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["db", "primer"]]));
  writeFileSync(join(dir, "state"), "db=running none\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    module service primer\/db$/m, r.out);
  assert.doesNotMatch(r.out, /^  FAIL  module service/m, r.out);
});

test("a running service that the resolver cannot reach fails, naming its module and service", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["api", "alpha"]]));
  writeFileSync(join(dir, "state"), "api=running healthy\n");
  writeFileSync(join(dir, "reach"), "alpha/api=fail:not addressable through the kernel\n");
  const r = await run(dir);
  assert.match(r.out, /^  FAIL  module service alpha\/api  running healthy: not addressable through the kernel$/m, r.out);
  assert.match(r.out, /check\(s\) failed\.$/m, r.out);
});

test("the baseline against a kernel without the reach route falls back to Docker's verdict", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["api", "alpha"]]));
  writeFileSync(join(dir, "state"), "api=running healthy\n");
  writeFileSync(join(dir, "reach"), "alpha/api=old\n");
  const r = await run(dir);
  assert.match(r.out, /^  ok    module service alpha\/api$/m, r.out);
  assert.doesNotMatch(r.out, /^  FAIL  module service/m, r.out);
});

test("a service with neither a port nor a health check is listed, never failed", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["db", "primer", { expose: [] }]]));
  writeFileSync(join(dir, "state"), "db=running none\n");
  const r = await run(dir);
  assert.match(r.out, /^  skip  module service primer\/db \(its image declares no health check and no port\)$/m, r.out);
  assert.doesNotMatch(r.out, /^  FAIL  module service/m, r.out);
});

test("an on_demand service (a compose profile) is not probed: the host never starts one", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), moduleModel([["runner", "ci", { profiles: ["ci"] }]]));
  const r = await run(dir);
  assert.doesNotMatch(r.out, /^  (ok|FAIL|skip)  module service ci\/(runner|ci-runner)/m, r.out);
});

test("a compose model that cannot be read skips the probe rather than failing every service", async () => {
  const dir = checkout();
  writeFileSync(join(dir, "modules.json"), "__unreadable__");
  const r = await run(dir);
  assert.match(r.out, /^  skip  module services \(the compiled compose could not be read\)$/m, r.out);
  assert.doesNotMatch(r.out, /^  FAIL  module service/m, r.out);
});

// The kernel admin check: the accounts page (a 200 body with "Sign in") or, under `login: oidc`, a 303 to this same
// host's /auth/oidc/start. The check must not follow the redirect, and anything else is a failure apply would roll back.
const kernelAdmin = (out) => out.split("\n").find((l) => /^  (ok    |FAIL  )kernel admin \(127\.0\.0\.1:3120\)/.test(l)) ?? "";

test("the kernel admin check passes on the accounts sign-in page", async () => {
  const dir = checkout({ healthz: { 3120: "ok" } });
  writeFileSync(join(dir, "signin"), "200\n<!doctype html><h1>Sign in</h1>\n");
  const r = await run(dir);
  assert.match(kernelAdmin(r.out), /^  ok    kernel admin \(127\.0\.0\.1:3120\)$/, r.out);
});

test("the kernel admin check passes on an OIDC 303 to this host's /auth/oidc/start", async () => {
  const dir = checkout({ healthz: { 3120: "ok" } });
  writeFileSync(join(dir, "signin"), "303 http://127.0.0.1:3120/auth/oidc/start?next=%2F\n");
  const r = await run(dir);
  assert.match(kernelAdmin(r.out), /^  ok    kernel admin \(127\.0\.0\.1:3120\)$/, r.out);
});

test("the kernel admin check fails on a 200 without Sign in, or a 303 elsewhere", async () => {
  for (const signin of ["200\n<p>Not the sign-in page</p>\n", "303 https://idp.example.com/auth/oidc/start?next=%2F\n", "303 http://127.0.0.1:3120/auth/totp\n", "500\n"]) {
    const dir = checkout({ healthz: { 3120: "ok" } });
    writeFileSync(join(dir, "signin"), signin);
    const r = await run(dir);
    assert.match(kernelAdmin(r.out), /^  FAIL  kernel admin \(127\.0\.0\.1:3120\)/, `${signin}: ${r.out}`);
  }
});

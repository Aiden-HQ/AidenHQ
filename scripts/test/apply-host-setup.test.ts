// The host provisioning trigger (ops/apply-config-work.sh provisionHost, ops/vm/host-setup-hash.sh, ops/units/aidenhq-host-setup.*):
// apply runs as the instance user, so a changed provisioning input only replaces a marker the root path unit watches; setup
// then runs itself. The marker is written on the good path and only when its hash changes, so a failed or reverted
// generation never reprovisions the host. A fake units directory and a fake hash script stub what apply reads, as the
// superseded-image sweep stubs docker; the apply source is sliced to the one function under test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const work = readFileSync(join(repo, "ops/apply-config-work.sh"), "utf8");

// A checkout with a fake `ops/vm/host-setup-hash.sh` that reads whatever the test puts in HASH_INPUT, so a "changed input"
// is a changed hash and nothing else. The units dir is a temp dir; the marker path is the test's own file.
function checkout(dir: string, hashInput: string) {
  mkdirSync(join(dir, "ops/vm"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, "config/exposure"), "public\n");
  writeFileSync(join(dir, "ops/vm/host-setup-hash.sh"), `#!/usr/bin/env bash\nprintf '%s' "$HASH_INPUT" | sha256sum | cut -d' ' -f1\n`);
  chmodSync(join(dir, "ops/vm/host-setup-hash.sh"), 0o755);
  writeFileSync(join(dir, "inputs"), hashInput);
  return join(dir, "ops/vm/host-setup-hash.sh");
}

// provisionHost exactly as the apply has it, sliced out of the file by its first and last line.
const provisionSource = (() => {
  const lines = work.split("\n");
  const start = lines.findIndex((l) => l.startsWith("provisionHost() {"));
  assert.ok(start >= 0, "provisionHost in ops/apply-config-work.sh");
  const end = lines.indexOf("}", start);
  return lines.slice(start, end + 1).join("\n");
})();

// Run just provisionHost, in a shell that has HASH_INPUT from the test's input file.
function runProvision(dir: string, marker: string) {
  const mode = join(dir, "mode");
  // The root-owned inputs: the mode and the hash setup last finished. An unchanged hash only skips when setup finished it,
  // which this test's stub has ("done" is the file the test flips when it simulates a failed run).
  const done = existsSync(join(dir, "failed")) ? "nothing-finished" : createHash("sha256").update(readFileSync(join(dir, "inputs"), "utf8")).digest("hex");
  writeFileSync(mode, `AIDENHQ_EXPOSURE=public\nAIDENHQ_NO_TAILSCALE=0\nAIDENHQ_HOST_SETUP_DONE=${done}\n`);
  // provisionHost also asks whether HEAD is on origin/main (a NOTICE for a product fork). The test checkout has no remote, so
  // a fake `git` answering that one question keeps the assertion on the marker behaviour.
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin/git"),
    `#!/usr/bin/env bash\ncase "$*" in *merge-base*--is-ancestor*) exit 0 ;; *rev-parse*--short*) echo 0123456 ;; *) exit 0 ;; esac\n`);
  chmodSync(join(dir, "bin/git"), 0o755);
  const script = `${provisionSource}\nexport HASH_INPUT="$(cat ${dir}/inputs)"\nexport AIDENHQ_HOST_SETUP_MARKER=${marker}\nexport AIDENHQ_HOST_SETUP_MODE_FILE=${mode}\nexport PATH=${dir}/bin:$PATH\nproduct_dir=${dir}\nprovisionHost 7\n`;
  const r = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8", env: { ...process.env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test("a good generation writes the marker when the provisioning inputs change, and not when they have not", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-setup-"));
  checkout(dir, "first");
  const marker = join(dir, "state/aidenhq-host-setup.env");
  const first = runProvision(dir, marker);
  assert.equal(first.status, 0, first.err);
  assert.ok(existsSync(marker), `the first good generation writes the marker: ${first.err}`);
  const written = readFileSync(marker, "utf8");
  // A bare hash: the unit's inputs (user, mode, checkout) are root's in /etc/default/aidenhq-host-setup, never here.
  assert.match(written, /^[0-9a-f]{64}\n$/);

  // Same inputs: the marker is left byte for byte alone (mtime would move if it were rewritten).
  const before = readFileSync(marker, "utf8");
  const again = runProvision(dir, marker);
  assert.equal(again.status, 0, again.err);
  assert.equal(readFileSync(marker, "utf8"), before, "an unchanged hash does not rewrite the marker");
  assert.doesNotMatch(again.out, /starts setup/);

  // A changed input (the fake hash changes with it): the marker is replaced and the root unit is what runs setup.
  writeFileSync(join(dir, "inputs"), "second");
  const changed = runProvision(dir, marker);
  assert.equal(changed.status, 0, changed.err);
  assert.notEqual(readFileSync(marker, "utf8"), before, "a changed hash replaces the marker");
  assert.match(changed.out, /aidenhq-host-setup\.path starts setup/);
});

test("a request setup never finished is written again, so a failed run is retried instead of waiting for a reboot", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-setup-"));
  checkout(dir, "first");
  const marker = join(dir, "state/aidenhq-host-setup.env");
  assert.equal(runProvision(dir, marker).status, 0);
  const hash = readFileSync(marker, "utf8");
  // Setup never recorded finishing this hash (its run failed): the same request must be written again, because PathChanged=
  // only fires on a change and the marker otherwise looks done.
  writeFileSync(join(dir, "failed"), "");
  const retried = runProvision(dir, marker);
  assert.equal(retried.status, 0, retried.err);
  assert.equal(readFileSync(marker, "utf8"), hash, "the same hash, rewritten");
  assert.match(retried.out, /aidenhq-host-setup\.path starts setup/, "a retry is asked for, not skipped");
});

test("a failed generation never writes the marker: provisionHost runs only after genMark good", () => {
  // The call site is on the good path, after `genMark "$n" good` and before the reclaim; the failed path (the else branch)
  // marks the generation failed and reverts, and never calls provisionHost.
  const good = work.indexOf('genMark "$n" good');
  const call = work.indexOf('provisionHost "$n"');
  const failed = work.indexOf('genMark "$n" failed');
  assert.ok(good >= 0 && call > good && failed > call, "provisionHost sits between the good mark and the failed mark");
  // The failed generation's own path (the else branch) and the revert path both come after it, so neither reaches it.
  assert.match(work, /genMark "\$n" good\n(?:    [^\n]*\n)*?    provisionHost "\$n"/, "the good mark precedes the call");
  assert.equal((work.match(/provisionHost "\$n"/g) ?? []).length, 1, "one call site, on the good path");
});

test("the root unit runs setup from the applied checkout, and the path unit watches the marker apply writes", () => {
  const service = readFileSync(join(repo, "ops/units/aidenhq-host-setup.service"), "utf8");
  const path = readFileSync(join(repo, "ops/units/aidenhq-host-setup.path"), "utf8");
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  // One root-owned EnvironmentFile: the instance user writes the marker (the path unit), but never names an input a root
  // command runs with. setup reads from that checkout and runs as the instance user it recorded.
  const envFiles = service.split("\n").filter((l) => l.startsWith("EnvironmentFile="));
  assert.deepEqual(envFiles, ["EnvironmentFile=/etc/default/aidenhq-host-setup"]);
  // Root never runs the user's checkout: a root-owned runner exports the applied commit into root's copy first.
  assert.match(service, /^ExecStart=\/usr\/local\/sbin\/aidenhq-host-setup$/m);
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  assert.match(runner, /^bash "\$KROOT\/\$sha\/ops\/vm\/setup\.sh"$/m);
  assert.match(runner, /git clone -q --bare --no-local --upload-pack="runuser -u \$user -- git upload-pack"/);
  assert.ok(setup.includes('install -m 0755 "$src/host-setup-run.sh" /usr/local/sbin/aidenhq-host-setup'));
  assert.doesNotMatch(service, /host-setup\.env/, "apply's marker is a trigger, never an input");
  // The run is skipped when the marker already holds what the host was provisioned for (a boot, a second trigger).
  assert.match(service, /^ExecCondition=.*AIDENHQ_HOST_SETUP_DONE/m);
  // That condition reads the user's marker too: bounded, as the instance user (never root, so no symlink follow), so a big or
  // special file cannot hold a root unit until its timeout.
  assert.match(service, /^ExecCondition=.*runuser -u "\$AIDENHQ_USER" -- head -c 65 @MARKER_FILE@/m);
  assert.doesNotMatch(service, /ExecCondition=.*[^ ]cat @MARKER_FILE@/, "no unbounded root read");
  // A boot-time retry needs the network: a failed main fetch would otherwise never reschedule (the marker is not a change).
  assert.match(service, /^Wants=network-online\.target$/m);
  assert.match(service, /^After=network-online\.target$/m);
  // The checkout is root's: the run setup records is the tree it came from (root's verified copy), never the user's
  // checkout, which is passed separately as AIDENHQ_CHECKOUT for the generated files only.
  assert.ok(setup.includes("'AIDENHQ_USER=%s\\nAIDENHQ_NO_TAILSCALE=%s\\nAIDENHQ_EXPOSURE=%s\\nAIDENHQ_CHECKOUT=%s\\nAIDENHQ_HOST_SETUP_DONE=%s\\nAIDENHQ_HOST_SETUP_APPLIED=%s\\nAIDENHQ_PUBLIC_IF_MIGRATED=1\\n'"), "root inputs");
  assert.ok(setup.includes('"$USER_NAME" "$NO_TS" "$exposure" "$checkout" "$hash" "$applied" >"$unit_env"'), "the user's checkout is data for setup, its code comes from root's copy");
  assert.match(path, /^PathChanged=@MARKER_FILE@$/m);
  assert.match(path, /^Unit=aidenhq-host-setup\.service$/m);
  // setup installs both units, fills the marker path in (as aidenhq-public-fw.path does), writes the root inputs and records
  // the hash for this run so the apply that added the unit does not reprovision for inputs it just installed.
  assert.match(setup, /units\/aidenhq-host-setup\.service" >\/etc\/systemd\/system\/aidenhq-host-setup\.service/);
  assert.match(setup, /sed -e "s\|@MARKER_FILE@\|\$marker\|g"/);
  assert.match(setup, /host-setup-hash\.sh" "\$USER_NAME" "\$exposure" "\$NO_TS" "\$caddy"/);
  // The desired mode, never the temporary firewall mode setup derives from it: hashing `local` for a public host whose Caddy
  // is not compiled yet would leave the firewall there once the apply that compiles it runs.
  assert.match(setup, /^caddy="\$\{AIDENHQ_CADDY:-\}"$/m);
  assert.match(setup, /^case "\$caddy" in 0\|1\) ;; \*\) caddy=0; grep -qx '  caddy:' "\$checkout\/compose\.modules\.yaml" 2>\/dev\/null && caddy=1 ;; esac$/m);
  assert.doesNotMatch(setup, /host-setup-hash\.sh" "\$USER_NAME" "\$fw_mode"/);
  assert.match(setup, /AIDENHQ_HOST_SETUP_DONE=%s/);
});

test("the hash covers the desired exposure and the compiled front door, so a public host opens 443 once Caddy lands", () => {
  // The real hash script: the same inputs hash alike (apply and setup agree), and the caddy flag or the mode moves it. A
  // public host whose Caddy is not compiled runs a temporary `local` firewall; hashing that would freeze it there.
  const h = (exposure: string, caddy: string) =>
    spawnSync("bash", ["ops/vm/host-setup-hash.sh", "mudit", exposure, "0", caddy], { cwd: repo, encoding: "utf8" }).stdout.trim();
  assert.match(h("public", "0"), /^[0-9a-f]{64}$/);
  assert.equal(h("public", "0"), h("public", "0"), "the same inputs hash alike");
  assert.notEqual(h("public", "0"), h("public", "1"), "compiling the front door is a changed input");
  assert.notEqual(h("public", "0"), h("local", "0"), "the exposure mode is a changed input");
  assert.notEqual(h("public", "0"), h("tailscale", "0"));

  // Apply hashes this generation's compiled exposure and compose door; setup hashes the mode it was given and the checkout's
  // door. Both call the one script with four values, so the file setup records is the one the next apply compares.
  assert.match(provisionSource, /exposure="\$\(head -c 32 config\/exposure/);
  assert.match(provisionSource, /grep -qx '  caddy:'/);
  assert.match(provisionSource, /host-setup-hash\.sh "\$user" "\$exposure" "\$\{no_ts:-0\}" "\$caddy"/);
});

test("the runner only runs the generation whose inputs were requested, never a checkout a revert moved", () => {
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  // Setup's own hash, computed from root's copy of the commit, against the user's marker: a failed generation that reverted
  // the checkout after its request was written moves the tree to another product, and that one's pins must not install.
  assert.match(runner, /hash="\$\(bash "\$KROOT\/\$sha\/ops\/vm\/host-setup-hash\.sh"/);
  assert.match(runner, /\[ "\$request" = "\$hash" \]/);
  assert.ok(runner.indexOf("request=") < runner.indexOf('bash "$KROOT/$sha/ops/vm/setup.sh"'), "the check runs before setup");
});

test("the runner reads the marker as the instance user, bounded, and never logs what it read", () => {
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  // A root follow of a symlinked marker would read a root-only file; a root echo of its contents would put them in a journal
  // the instance user can read. Read as the user, bound the length, and only ever report that it is not a hash.
  assert.match(runner, /request="\$\(runuser -u "\$user" -- head -c 65 "\$marker"/);
  assert.match(runner, /\[ "\$request" =~ \^\[0-9a-f\]\{64\}\$ \]/);
  assert.doesNotMatch(runner, /die "[^"]*\$request/, "the refusal never quotes the marker");
  assert.ok(runner.indexOf('request="$(runuser') < runner.indexOf('bash "$KROOT/$sha/ops/vm/setup.sh"'));
});

test("the runner verifies the commit against product main before any of its code runs as root", () => {
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  const clone = readFileSync(join(repo, "ops/vm/host-setup-hash.sh"), "utf8");
  // The request hash is not authorization: the commit must be one product main carries, checked from root's own clone over
  // https, and the check sits (with the export) BEFORE the hash script or setup from the generation runs.
  assert.match(runner, /git -C "\$PRODUCT_GIT" fetch -q --no-tags --filter=blob:none/);
  assert.match(runner, /git -C "\$PRODUCT_GIT" merge-base --is-ancestor "\$sha" refs\/heads\/main/);
  assert.match(runner, /\[ "\$trusted" = 1 \] \|\| die/);
  const verify = runner.indexOf('[ "$trusted" = 1 ] || die');
  const exported = runner.indexOf("git clone -q --bare");
  assert.ok(verify > exported, "the commit is exported before it is verified");
  assert.ok(verify < runner.indexOf("hash=\"$(bash \"$KROOT/$sha/ops/vm/host-setup-hash.sh\""), "verified before the generation's hash script runs");
  assert.ok(verify < runner.indexOf('bash "$KROOT/$sha/ops/vm/setup.sh"'), "verified before setup runs");
  // A commit setup already ran as root is trusted too: a rollback to a commit this host provisioned must reconverge after a
  // reboot, when the network is down or the checkout is momentarily there. The record is read as the instance user, so root's
  // git ownership check never trips on their tree.
  assert.match(runner, /AIDENHQ_HOST_SETUP_APPLIED/);
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  assert.match(setup, /AIDENHQ_HOST_SETUP_APPLIED=%s/);
  // The record names only the commit the runner verified (AIDENHQ_HOST_SETUP_SHA); a run by hand leaves it empty rather than
  // record a fresh HEAD a later apply could have moved, which the runner would then trust without the main check.
  assert.match(setup, /applied="\$\{AIDENHQ_HOST_SETUP_SHA:-\}"/);
  assert.doesNotMatch(setup, /applied=.*rev-parse HEAD/, "no fallback to a live HEAD as a trust record");
  assert.match(runner, /export AIDENHQ_HOST_SETUP_SHA="\$sha"/);
  // And setup's file stays the one hash both sides compute (provisionHost, the runner): the same list, no second copy here.
  assert.match(clone, /cat ops\/vm\/host-setup-hash\.sh ops\/vm\/setup\.sh ops\/vm\/host-setup-run\.sh/);
  assert.doesNotMatch(runner, /printf 'user=%s\\nexposure=%s/, "one hash implementation, in host-setup-hash.sh");
});

test("an automatic host run reads root's recorded interface, migrates a pre-upgrade .env value once, and records `none`", () => {
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  // The root unit's run is AIDENHQ_AUTOMATIC=1: a live .env value must not name the interface the public firewall filters on.
  assert.match(runner, /AIDENHQ_AUTOMATIC=1/);
  // Root's own record decides first; only when root has none (a host set up before root recorded it) does setup migrate the
  // owner's .env value once, read as the instance user so root never follows a symlink in their tree.
  assert.match(setup, /if \[ "\$\{AIDENHQ_AUTOMATIC:-0\}" = 1 \]; then\n  # Automatic runs decide from root's record first\.[\s\S]*?public_if="\$\(recorded_if\)"\n  \[ -n "\$public_if" \] \|\| public_if="\$\{AIDENHQ_PUBLIC_IF:-\}"\n  if \[ "\$\(migrated_if\)" != 1 \]; then/);
  assert.match(setup, /runuser -u "\$USER_NAME" -- sed -n .*AIDENHQ_PUBLIC_IF/);
  // The record is written whenever the resolved interface is set, `none` included, whatever its source: a pre-upgrade `none`
  // must survive the upgrade, not be dropped and let the default route install the firewall.
  assert.match(setup, /if \[ -n "\$public_if" \]; then\n  printf 'AIDENHQ_PUBLIC_IF=%s\\n' "\$public_if" >>"\$unit_env"/);
  assert.doesNotMatch(setup, /if \[ "\$public_if" != none \] \|\|/, "no record step that drops a `none` read from .env");
});

// The interface resolution and record, sliced verbatim out of setup.sh so the test exercises the real code (not a copy).
const interfaceSource = (() => {
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  const fnStart = setup.indexOf("env_setting() {");
  const fnEnd = setup.indexOf("\n", setup.indexOf("# no .env yet on a fresh host", fnStart)) + 1;
  const readStart = setup.indexOf("# AIDENHQ_PUBLIC_IF comes from the environment");
  // The resolution's last line: a line of its own, so the `[ -n "$public_if" ] ||` inside the automatic branch does not match.
  const resolveEnd = setup.indexOf('\n[ -n "$public_if" ] || public_if="$(default_route_if)"', readStart) + 1;
  const recStart = setup.indexOf("# AIDENHQ_PUBLIC_IF is an explicit interface choice");
  const recIf = setup.indexOf('if [ -n "$public_if" ]; then', recStart);
  const recEnd = setup.indexOf("fi\n", recIf) + 3;
  // The root's input file as setup writes it, so the record half also carries AIDENHQ_PUBLIC_IF_MIGRATED.
  const writeStart = setup.indexOf("printf 'AIDENHQ_USER=%s");
  const writeEnd = setup.indexOf(">\"$unit_env\"\n", writeStart) + '>"$unit_env"\n'.length;
  assert.ok(fnStart >= 0 && fnEnd > fnStart && readStart > fnEnd && resolveEnd > readStart && recIf > recStart && recEnd > recIf);
  assert.ok(writeStart >= 0 && writeEnd > writeStart, "the root input write");
  return {
    fns: setup.slice(fnStart, fnEnd),
    resolve: setup.slice(readStart, resolveEnd),
    record: setup.slice(recIf, recEnd),
    write: setup.slice(writeStart, writeEnd),
  };
})();

// Run the real resolution + record over a temp record file and .env. `runuser` is shimmed to run its command as the test's
// own user (no root here); default_route_if returns the test's route.
function resolveInterface(
  dir: string,
  env: Record<string, string>,
  opts: { recorded?: string; dotenv?: string; route?: string; migrated?: boolean },
) {
  const record = join(dir, "unit_env");
  const lines = ["AIDENHQ_USER=aiden"];
  if (opts.recorded !== undefined) lines.push(`AIDENHQ_PUBLIC_IF=${opts.recorded}`);
  // A record written by this version carries the migration flag; one without it is a host that predates the flag (its
  // interface is whatever setup recorded, or nothing).
  if (opts.migrated) lines.push("AIDENHQ_PUBLIC_IF_MIGRATED=1");
  writeFileSync(record, lines.join("\n") + "\n");
  if (opts.dotenv !== undefined) writeFileSync(join(dir, ".env"), opts.dotenv);
  const script = `set -euo pipefail
USER_NAME=aiden NO_TS=0 exposure=public hash=abc applied=
checkout=${dir}
unit_env=${record}
runuser() { shift 3; "$@"; }
default_route_if() { printf '%s' "${opts.route ?? ""}"; }
${interfaceSource.fns}
${interfaceSource.resolve}
printf 'RESOLVED=%s' "$public_if"
${interfaceSource.write}
${interfaceSource.record}
`;
  const r = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
  return { status: r.status, out: r.stdout.replace(/^RESOLVED=/, ""), err: r.stderr, record: readFileSync(record, "utf8") };
}

// The record write alone, over a temp file: what a successful run leaves for the next automatic run to read.
function writeRecord(dir: string, interfaceName: string) {
  const record = join(dir, "unit_env");
  writeFileSync(record, "AIDENHQ_USER=aiden\n");
  const script = `set -euo pipefail
USER_NAME=aiden NO_TS=0 exposure=public checkout=${dir} hash=abc applied= unit_env=${record}
public_if=${interfaceName}
${interfaceSource.write}
${interfaceSource.record}
`;
  const r = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr.toString());
  return readFileSync(record, "utf8");
}

test("a pre-upgrade .env interface survives the first automatic run, `none` included, and a recorded value wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-if-"));
  // Old host: .env names the real public door, root has recorded nothing yet. The automatic run migrates it once.
  const migrated = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1" }, { dotenv: "AIDENHQ_PUBLIC_IF=eth1\n", route: "eth0" });
  assert.equal(migrated.status, 0, migrated.err);
  assert.equal(migrated.out, "eth1", "an .env interface is migrated before the default route is used");
  assert.match(migrated.record, /^AIDENHQ_PUBLIC_IF=eth1$/m, "and recorded for every run after");
  assert.match(migrated.record, /^AIDENHQ_PUBLIC_IF_MIGRATED=1$/m, "and the migration is marked done");

  // Old LAN-only host: `.env` holds the explicit `none` opt-out. It must be carried across and recorded, not dropped so the
  // default route firewalls the LAN interface.
  const optOut = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1" }, { dotenv: "AIDENHQ_PUBLIC_IF=none\n", route: "eth0" });
  assert.equal(optOut.status, 0, optOut.err);
  assert.equal(optOut.out, "none");
  assert.match(optOut.record, /^AIDENHQ_PUBLIC_IF=none$/m, "the opt-out is recorded, whatever its source");

  // The finding's case: a record that already holds the default route (written before the owner's value was migrated). The
  // un-migrated record must NOT win over the owner's .env, or `none` stays ignored and the LAN interface is firewalled.
  const staleRecord = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1" },
    { recorded: "eth0", dotenv: "AIDENHQ_PUBLIC_IF=none\n", route: "eth0" });
  assert.equal(staleRecord.status, 0, staleRecord.err);
  assert.equal(staleRecord.out, "none", "the owner's opt-out replaces a guessed record before migration");
  assert.match(staleRecord.record, /^AIDENHQ_PUBLIC_IF_MIGRATED=1$/m);

  // A multi-interface host too: a guessed eth0 record yields to the owner's eth1.
  const staleMulti = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1" },
    { recorded: "eth0", dotenv: "AIDENHQ_PUBLIC_IF=eth1\n", route: "eth0" });
  assert.equal(staleMulti.out, "eth1");

  // The unit's EnvironmentFile puts root's record into the environment as well: the record (eth0) arrives the same way, so an
  // un-migrated host resolves the owner's `.env` over it rather than being short-circuited by the environment variable.
  const viaFile = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1", AIDENHQ_PUBLIC_IF: "eth0" },
    { recorded: "eth0", dotenv: "AIDENHQ_PUBLIC_IF=none\n", route: "eth0" });
  assert.equal(viaFile.status, 0, viaFile.err);
  assert.equal(viaFile.out, "none", "the EnvironmentFile value is the record, not a value that beats .env before migration");
  assert.match(viaFile.record, /^AIDENHQ_PUBLIC_IF=none$/m);

  // Once migrated, a later .env value is ignored on the automatic run: the record alone decides.
  const recorded = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1" },
    { recorded: "eth2", dotenv: "AIDENHQ_PUBLIC_IF=eth1\n", route: "eth0", migrated: true });
  assert.equal(recorded.status, 0, recorded.err);
  assert.equal(recorded.out, "eth2");

  // .env gone after migration: the record still holds.
  const noDotenv = resolveInterface(dir, { AIDENHQ_AUTOMATIC: "1" }, { recorded: "eth2", route: "eth0", migrated: true });
  assert.equal(noDotenv.out, "eth2");

  // A run by hand (no AIDENHQ_AUTOMATIC) still takes the owner's .env, and an explicit environment value beats both.
  const byHand = resolveInterface(dir, {}, { dotenv: "AIDENHQ_PUBLIC_IF=eth1\n", route: "eth0" });
  assert.equal(byHand.out, "eth1");
  const fromEnv = resolveInterface(dir, { AIDENHQ_PUBLIC_IF: "eth9" }, { recorded: "eth2", dotenv: "AIDENHQ_PUBLIC_IF=eth1\n" });
  assert.equal(fromEnv.out, "eth9");
});

test("the root record marks the interface migration done, so .env is read once and never again", () => {
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  // The flag is written on every successful run (beside the resolved interface), so a host with an old, guessed record
  // migrates exactly once.
  assert.match(setup, /AIDENHQ_PUBLIC_IF_MIGRATED=1/);
  assert.match(setup, /migrated_if\(\) \{ sed -n 's\/\^AIDENHQ_PUBLIC_IF_MIGRATED=\/\/p'/);
  // The write itself, run over a temp file.
  const dir = mkdtempSync(join(tmpdir(), "host-record-"));
  const record = writeRecord(dir, "eth1");
  assert.match(record, /^AIDENHQ_PUBLIC_IF=eth1$/m);
  assert.match(record, /^AIDENHQ_PUBLIC_IF_MIGRATED=1$/m);
  assert.match(record, /^AIDENHQ_HOST_SETUP_DONE=abc$/m);
});

test("live-restore is in daemon.json before the pinned Docker install, Docker's first start and the apt upgrade", () => {
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  const write = setup.indexOf(`daemon_merge '.["live-restore"] = true'`);
  // The pinned install is the one that can restart dockerd: pins.json lists docker-ce, and its postinst restarts the daemon.
  const pins = setup.indexOf('apt-get -y install --allow-downgrades --allow-change-held-packages "${apt_pins[@]}"');
  const runsc = setup.indexOf(`daemon_merge --arg p "$runsc_bin" '.runtimes.runsc.path = $p'`);
  const upgrade = setup.indexOf("apt-get -y upgrade");
  const start = setup.indexOf("systemctl enable --now docker");
  // On a host's first run the daemon.json write must come before BOTH the first docker start and the apt upgrade: either one
  // can restart the daemon, and a live-restore written after that restart cannot bring back what it already stopped.
  assert.ok(write >= 0, "live-restore is written");
  assert.ok(pins >= 0, "the pinned install is present");
  assert.ok(write < pins, "written before the pinned docker-ce install whose postinst restarts dockerd");
  assert.ok(write < upgrade, "written before the distro upgrade that may upgrade docker-ce");
  assert.ok(write < start, "written before Docker is first started");
  // runsc does not exist until that install: its runtime entry comes after it, never pointing at a missing binary.
  assert.ok(runsc > pins, "the runsc runtime entry is written after runsc is installed");
  // Applying the keys does not stop a container: a running daemon is reloaded (docker's Reload table carries live-restore and
  // runtimes), and a restart is only the fallback for a unit whose reload is not wired. That is inside the merge helper the
  // call above runs.
  const helper = setup.slice(setup.indexOf("daemon_merge() {"), setup.indexOf("}", setup.indexOf("systemctl reload docker")));
  assert.match(helper, /systemctl reload docker \|\| systemctl restart docker/);
  assert.match(helper, /systemctl is-active --quiet docker/);
});

test("setup uses one snapshot of the mode and the door for the firewall and the done hash", () => {
  const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  // The caddy flag is read once, before the firewall decision, and the done hash reuses it: a later apply moving
  // compose.modules.yaml between the two reads cannot close 443 on a generation that asked for it, or record completion
  // for a mode it did not install.
  const read = setup.indexOf('caddy="${AIDENHQ_CADDY:-}"');
  const firewall = setup.indexOf("fw_mode=local");
  const hash = setup.indexOf('hash="$(bash "$src/host-setup-hash.sh"');
  assert.ok(read >= 0 && read < firewall && firewall < hash, "one read, before the firewall and the hash");
  assert.equal((setup.match(/grep -qx '  caddy:'/g) ?? []).length, 1, "the tree is consulted only as the fallback, once");
  // The runner passes both, from the same generation it verified, so setup never derives either under a moving tree.
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  assert.match(runner, /export AIDENHQ_CHECKOUT="\$checkout" AIDENHQ_USER="\$user" AIDENHQ_EXPOSURE="\$exposure" AIDENHQ_CADDY="\$caddy"/);
});

test("the runner reads the checkout's exposure as the user, never quoting it, and asks for a run a mid-flight request needs", () => {
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  // config/exposure is in the user's tree: read as it (no root follow of a symlink), and the refusal never repeats its bytes.
  assert.match(runner, /exposure="\$\(runuser -u "\$user" -- head -c 32 "\$checkout\/config\/exposure"/);
  assert.doesNotMatch(runner, /die "[^"]*\$exposure/, "the invalid-mode refusal never quotes the value");
  // A newer marker written while setup ran: ask for one more run instead of waiting for another apply or a reboot.
  const tail = runner.slice(runner.indexOf('bash "$KROOT/$sha/ops/vm/setup.sh"'));
  assert.match(tail, /now="\$\(runuser -u "\$user" -- head -c 65 "\$marker"/);
  assert.match(tail, /\[ "\$now" = "\$request" \] \|\| systemctl --no-block restart aidenhq-host-setup\.service/);
  // Provisioning succeeded: the retry is requested, and the runner still exits 0.
  assert.match(tail, /exit 0/);
});

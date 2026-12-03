// ops/vm/setup.sh and needrestart (Aiden-HQ/AidenHQ#2574): during setup's apt work needrestart must only list what it would
// restart, and must never restart a user@<uid> manager — the systemd instance the installer itself runs under. A user manager
// restart kills the installer halfway with no error, because setup exports DEBIAN_FRONTEND=noninteractive and needrestart reads
// that as "act without asking". The script is sliced from its top to the first package install and run against stubs, so no
// root and no host change is needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
const firstApt = script.search(/^apt-get -y install ca-certificates/m);
assert.ok(firstApt > 0, "the first apt install is still in ops/vm/setup.sh");
const head = script.slice(0, firstApt);

// Runs the head of setup.sh with every /etc path redirected into a temp tree: `install` copies the drop-in there and the
// script's own `apt-get` records the NEEDRESTART_MODE it was called with instead of running. The script must sit beside a
// pins.json (it refuses to run without one), so the slice is written into a copy of ops/vm.
function runHead() {
  const dir = mkdtempSync(join(tmpdir(), "vm-setup-"));
  copyFileSync(join(repo, "ops/vm/pins.json"), join(dir, "pins.json"));
  writeFileSync(join(dir, "setup.sh"), head.replaceAll("/etc/", `${join(dir, "bin", "etc")}/`));
  const bin = join(dir, "bin");
  const etc = join(bin, "etc");
  mkdirSync(join(etc, "apt", "apt.conf.d"), { recursive: true });
  mkdirSync(join(etc, "needrestart"), { recursive: true });
  // The release check reads /etc/os-release: a supported one, as the install target would be.
  writeFileSync(join(etc, "os-release"), 'UBUNTU_CODENAME=noble\nVERSION_CODENAME=noble\n');
  // install(1) as the script uses it: `-d -m 0755 <dir>` makes the dir, `-m 0644 <src> <dst>` copies the file.
  writeFileSync(
    join(bin, "install"),
    '#!/bin/bash\nif [[ " $* " == *" -d "* ]]; then mkdir -p "${@: -1}"; else cp "${@: -2:1}" "${@: -1}"; fi\n',
    { mode: 0o755 },
  );
  const log = join(dir, "apt.log");
  writeFileSync(
    join(bin, "apt-get"),
    `#!/bin/bash\nprintf '%s %s\\n' "\${NEEDRESTART_MODE:-unset}" "\${NEEDRESTART_SUSPEND:-unset}" >>'${log}'\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "apt-cache"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  const run = spawnSync("bash", [join(dir, "setup.sh")], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, AIDENHQ_USER: "alice", AIDENHQ_CHECKOUT: repo },
    cwd: dir,
  });
  return { dir, etc, run, log };
}

test("setup exports NEEDRESTART_MODE=l and suspends the apt hook before its first apt call", () => {
  const { run, log } = runHead();
  assert.equal(run.status, 0, `the head of setup.sh ran: ${run.stderr}`);
  const seen = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual([...new Set(seen)], ["l 1"], "every apt call sees the list-only mode and a suspended hook");
  // Exported, not bare shell variables: apt's needrestart hook is a child process and only inherits an export.
  assert.match(script, /^export NEEDRESTART_MODE=l$/m);
  assert.match(script, /^export NEEDRESTART_SUSPEND=1$/m);
  assert.ok(script.indexOf("export NEEDRESTART_MODE=l") < firstApt, "the mode is exported before the first apt-get");
  // 24.04.0 images' needrestart 3.6-7ubuntu4 lets its apt hook (`-m u`) force automatic mode after reading NEEDRESTART_MODE;
  // only NEEDRESTART_SUSPEND stops that hook from running needrestart at all (LP #2068543, fixed in 3.6-7ubuntu4.1).
  assert.ok(script.indexOf("export NEEDRESTART_SUSPEND=1") < firstApt, "the hook is suspended before the first apt-get");
});

test("the needrestart drop-in keeps the vault override and never restarts a user@ manager", () => {
  const { run, etc } = runHead();
  assert.equal(run.status, 0, `the head of setup.sh ran: ${run.stderr}`);
  const conf = readFileSync(join(etc, "needrestart", "conf.d", "50-aidenhq.conf"), "utf8");
  assert.match(conf, /^\$nrconf\{override_rc\}\{qr\(\^aidenhq-vault\)\} = 0;$/m, "the vault override stays");
  assert.match(conf, /^\$nrconf\{override_rc\}\{qr\(\^user@\)\} = 0;$/m, "user@ units are never restarted");
  assert.match(conf, /Aiden-HQ\/AidenHQ#2574/, "the comment names the issue");
});

test("setup prints the services still pending a restart, tolerating a missing needrestart or its failure", () => {
  const start = script.indexOf("if command -v needrestart >/dev/null; then");
  const end = script.indexOf('echo "setup done"');
  assert.ok(start > 0 && start < end, "the reporting block sits just before setup done");
  const block = script.slice(start, end);
  assert.match(block, /needrestart -b \|\| true/, "a non-zero needrestart does not fail setup");
  // Behaviour under `set -euo pipefail`: a failing needrestart still leaves the block (and so setup) at exit 0.
  for (const [name, body] of [["succeeds", "#!/bin/bash\necho 'NEEDRESTART-VER: 3.5'\n"], ["fails", "#!/bin/bash\nexit 7\n"]] as const) {
    const bin = mkdtempSync(join(tmpdir(), "vm-setup-nr-"));
    writeFileSync(join(bin, "needrestart"), body, { mode: 0o755 });
    const out = spawnSync("bash", ["-euo", "pipefail", "-c", block], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(out.status, 0, `a needrestart that ${name} does not fail the run: ${out.stderr}`);
    assert.match(out.stdout, /services still using upgraded libraries/);
  }
  // And with no needrestart at all the block prints nothing and passes.
  const empty = mkdtempSync(join(tmpdir(), "vm-setup-nr-"));
  // An empty PATH (bash is named by its absolute path): nothing named needrestart can be found.
  const out = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", block], { encoding: "utf8", env: { PATH: empty } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), "", "no needrestart: nothing printed");
});

// Ordering and wording inside the ops/*.sh scripts that no run exercises: what comes before what, and which commands appear once.
import { check as test, assert, read } from "./lib.ts";

const work = read("ops/apply-config-work.sh");
const apply = work;
const service = read("ops/units/prune-docker.service");
// A script's commands, without the comment lines that talk about them.
const commands = (text: string) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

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

test("live-restore is in daemon.json before the pinned Docker install, Docker's first start and the apt upgrade", () => {
  const setup = read("ops/vm/setup.sh");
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

test("the unit and the apply run the same one script, bounded, and the unit's failure reaches systemd", () => {
  const execs = service.split("\n").filter((l) => l.startsWith("ExecStart="));
  assert.deepEqual(execs, ["ExecStart=/usr/bin/env bash ${AIDENHQ_DIR}/ops/prune-docker.sh"], "one unprefixed step: its exit status is the unit's");
  assert.match(service, /^Environment=AIDENHQ_DIR=/m);
  assert.match(service, /^EnvironmentFile=-%h\/\.config\/aidenhq-prune-docker\.env$/m, "the applied checkout wins over the one setup recorded");
  assert.ok(Number(/^TimeoutStartSec=(\d+)min$/m.exec(service)?.[1]) >= 40, "above the 15 + 10 min prunes");
  // The apply sources the script before it checks anything out (a revert's older checkout may not have it) and calls the
  // function once, in the reclaim every path runs; a failing prune never changes the apply's status.
  assert.match(apply, /^\s*\. ops\/prune-docker\.sh$/m);
  assert.equal((commands(apply).match(/^\s*aidenhq_prune_docker \|\| true$/gm) ?? []).length, 1);
  assert.doesNotMatch(commands(apply), /docker (builder|image|container) prune/, "no second copy of the prunes in the apply");
  // Enabling is not starting: on a fresh host a prune run can fail (a cold `docker system df` past its cap) and must not
  // make the install fail, so setup enables the timer (and the service, for boot) without `--now` on the service.
  const setup = read("ops/setup.sh");
  const now = /systemctl --user enable --now ([^\n]*)/.exec(setup)?.[1] ?? "";
  assert.ok(!/prune-docker\.service/.test(now), `setup starts prune-docker.service synchronously: ${now}`);
  assert.match(setup, /systemctl --user enable --now [^\n]*prune-docker\.timer/);
  assert.match(setup, /systemctl --user enable prune-docker\.service$/m);
});

test("the image prune skips the computer images, which the browser Dockerfile labels and every other computer image inherits", () => {
  const prunes = commands(read("ops/prune-docker.sh")).split("\n").filter((l) => /"\$docker" image prune/.test(l));
  assert.equal(prunes.length, 1);
  assert.ok(prunes[0].includes("--filter label!=aidenhq.keep=true"), prunes[0]);
  assert.match(read("services/computer/images/browser/Dockerfile"), /^LABEL aidenhq\.keep=true$/m);
  // Labelled images are never pruned, so an apply removes the superseded ones itself, once its generation is good.
  assert.match(apply, /retireUnits\n(    [^\n]*\n)*?    timeout -k 30s 5m bash ops\/prune-computer-images\.sh "\$GEN_DIR\/local-builds" \|\| true/);
  // The computer-image sweep still runs on the good path, before the shared reclaim that replaced the switch's own prunes.
  assert.match(apply, /prune-computer-images\.sh "\$GEN_DIR\/local-builds" \|\| true\n(    [^\n]*\n)*?    reclaimAfterApply/, "the sweep precedes the shared reclaim");
  assert.doesNotMatch(service, /prune-computer-images/);
});

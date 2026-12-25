// The service's HTTP API end to end over a stand-in ssh answering the recorded Ubuntu fixture: a check reads a host and reports the
// set each mode would install; a run installs exactly the named set (or refuses before anything is installed) and a reboot refuses
// when the host's pending state moved or the window is shut; keys are set and cleared by name; and no request carries a command.
// No host is touched, and no key leaves its file.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(30_000);
import assert from "node:assert/strict";
import { join } from "node:path";
import { createApi, type ApiDeps } from "../src/api.ts";
import { KeyFiles } from "../src/keys.ts";
import { fakeHost, KEY, PIN, REBOOT_STATE } from "./host.ts";
import { pendingId } from "../src/reboot.ts";
import { listHash } from "../src/apt.ts";
import { readMachines } from "../src/config.ts";
import { runPatch } from "../src/execute.ts";
import { withConnection } from "../src/ssh.ts";

type Host = ReturnType<typeof fakeHost>;
const ONE = { name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key" };
const INSTALL = "sudo -n flock -w 600 -x /var/lib/dpkg/lock-frontend env DEBIAN_FRONTEND=noninteractive apt-get install";

function service(h: Host, machines: Record<string, unknown>[] = [ONE], withKey = true) {
  const stateDir = join(h.root, "data");
  const keys = new KeyFiles(stateDir);
  if (withKey) keys.set("vm-one-key", KEY);
  const deps: ApiDeps = { machines: () => JSON.stringify(machines), timeZone: () => "UTC", keys, transport: h.transport, stateDir, log: () => undefined };
  const api = createApi(deps);
  const call = async (method: string, path: string, body: unknown = {}) => {
    const r = await api(method, path, typeof body === "string" ? body : JSON.stringify(body));
    return { status: r.status, body: r.body as Record<string, any> };
  };
  // A run is started, then read until it is done.
  const run = async (body: Record<string, unknown>) => {
    // The values a check would have shown: the security set's hash, the host key, the pending reboot.
    const shown = body.action === "patch" ? { hash: listHash(["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]) } : { pending_id: pendingId(REBOOT_STATE) };
    const started = await call("POST", "/runs", { id: `run-${Math.random().toString(36).slice(2, 12)}`, machine: "vm-one", fingerprint: PIN, ...shown, ...body });
    assert.ok(started.status === 202 || started.status === 200, JSON.stringify(started.body));
    const id = String(started.body.id);
    for (let i = 0; i < 4000; i++) {
      const r = await call("GET", `/runs/${id}`);
      if (r.body.state !== "running") return r.body;
      await new Promise((ok) => setTimeout(ok, 1));
    }
    throw new Error("the run never finished");
  };
  return { call, run, keys };
}

/** One named step of a journey: a failure says which. */
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch (e) { if (e instanceof Error) e.message = `${name}: ${e.message}`; throw e; }
}

const realInstalls = (h: Host) => h.read().filter((c) => c.cmd.startsWith(INSTALL) && !/apt-get -s /.test(c.cmd));
const rebooted = (h: Host) => h.read().some((c) => c.cmd.includes("systemctl reboot"));

test("reading a host: a check names what each mode would install and the pending reboot, and an unsupported, unconfigured, dropped or diskless host reads as itself", async () => {
  await step("a check reads a host, names the set each mode would install and the pending reboot, and carries no key", async () => {
    const h = fakeHost({ disk: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 41152736 1 18432000 7% /\n/dev/vda2 523248 1 430080 1% /boot" });
    const s = service(h);
    const r = await s.call("POST", "/check", { name: "vm-one" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual([r.body.row.state, r.body.row.pending, r.body.row.security, r.body.row.reboot_needed], ["ok", 3, 3, true]);
    assert.deepEqual(r.body.row, { name: "vm-one", distro: "Ubuntu 24.04.3", state: "ok", pending: 3, security: 3, security_known: true, reboot_needed: true, disk: { root_free_gb: 17.58, boot_free_gb: 0.41 }, updated_at: r.body.row.updated_at }, "the row is counts, disk and the time: no address, user, key or package");
    assert.deepEqual(r.body.readout.services, ["cron.service", "nginx.service", "ssh.service", "systemd-journald.service"]);
    // The run reports the fingerprint it pinned (and that it was the first pin), so the owner can compare it.
    assert.equal(r.body.fingerprint, PIN);
    assert.equal(r.body.first_pinned, true);
    assert.match(r.body.readout.security_note, /backported/);
    assert.equal(r.body.plan.security.count, 3);
    assert.equal(r.body.plan.security.hash, listHash(["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]));
    assert.equal(r.body.reboot.needed, true);
    assert.match(r.body.reboot.pending_id, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(r.body).includes("PRIVATE KEY"));
    assert.equal(realInstalls(h).length, 0, "a check installs nothing");
    assert.equal(rebooted(h), false);
  });

  await step("checking an unsupported host reports it as unsupported and runs nothing on it", async () => {
    const h = fakeHost({ fixture: "unsupported" });
    const r = await service(h).call("POST", "/check", { name: "vm-one" });
    assert.equal(r.body.ok, false);
    assert.equal(r.body.state, "unsupported");
    assert.match(r.body.detail, /only Ubuntu LTS and Debian stable/);
    assert.equal(r.body.row.pending, null);
  });

  await step("an absent unattended-upgrades unit reads as off, and a failed probe as unknown, never as on", async () => {
    const read = async (over: Parameters<typeof fakeHost>[0]) => (await service(fakeHost(over)).call("POST", "/check", { name: "vm-one" })).body;
    const absent = await read({ ua: "", uaCode: 1, uaErr: "Failed to get unit file state for unattended-upgrades.service: No such file or directory" });
    assert.equal(absent.ok, true);
    assert.equal(absent.readout.unattended_upgrades, false, "an absent unit is not an enabled skip");
    const unknown = await read({ ua: "", uaCode: 1, uaErr: "Failed to connect to bus: No medium found" });
    assert.equal(unknown.ok, true);
    assert.equal(unknown.readout.unattended_upgrades, null);
  });

  await step("a machine whose key is not set fails as a result, an unknown name says so, and one failure does not stop the next", async () => {
    const h = fakeHost();
    const s = service(h, [{ ...ONE, key: "missing-key" }, { ...ONE, name: "vm-two" }]);
    const one = await s.call("POST", "/check", { name: "vm-one" });
    assert.equal(one.body.ok, false);
    assert.equal(one.body.state, "failed");
    assert.match(one.body.detail, /no private key/);
    assert.equal((await s.call("POST", "/check", { name: "vm-two" })).body.ok, true);
    const none = await s.call("POST", "/check", { name: "nope" });
    assert.equal(none.status, 404);
    assert.match(none.body.error, /no enabled machine called nope/);
  });

  await step("a dropped connection is a failure, never 'no reboot needed'", async () => {
    const r = await service(fakeHost({ dropAfterOpen: true })).call("POST", "/check", { name: "vm-one" });
    assert.equal(r.body.state, "unreachable");
    assert.equal(r.body.row.reboot_needed, null);
  });

  await step("a host with no separate /boot is checked, not failed", async () => {
    const r = await service(fakeHost({ noBootDisk: true })).call("POST", "/check", { name: "vm-one" });
    assert.equal(r.body.ok, true);
    assert.equal(r.body.row.disk.boot_free_gb, null);
    assert.equal(r.body.row.pending, 3, "the rest of the read still happened");
  });
});

test("a patch run installs exactly the named set after the simulation, notes a read that failed afterwards, and is idempotent by its id", async () => {
  await step("a patch run installs exactly the named set, the simulation first, and says what the host did", async () => {
    const h = fakeHost();
    const s = service(h);
    const check = (await s.call("POST", "/check", { name: "vm-one" })).body;
    const out = (await s.run({ action: "patch", mode: "security", hash: check.plan.security.hash, fingerprint: PIN })).outcome;
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /3 packages installed/);
    assert.match(out.text, /Pinned host key SHA256:/);
    assert.deepEqual(out.installed, ["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]);
    assert.equal(out.reboot_needed, true);
    assert.match(out.pending_id, /^[0-9a-f]{64}$/, "a patch that needs a reboot names what a reboot run must bind to");
    const calls = h.read().map((c) => c.cmd);
    const sim = calls.findIndex((c) => c.startsWith("sudo -n flock -w 600 -x /var/lib/dpkg/lock-frontend env DEBIAN_FRONTEND=noninteractive apt-get -s install --only-upgrade"));
    const inst = calls.findIndex((c) => c.startsWith(`${INSTALL} --only-upgrade`));
    assert.ok(sim >= 0 && inst > sim, "the exact -s simulation runs before the install");
    assert.equal(calls[inst], `${INSTALL} --only-upgrade -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4 tzdata=2024b-1ubuntu1.1`);
    const LIST = "libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4 tzdata=2024b-1ubuntu1.1";
    // The refresh waits out the dpkg lock and fails when any one source fails; the space estimate is the same call as the install with --print-uris, on the same list, taking no lock.
    assert.ok(calls.includes("sudo -n flock -w 600 -x /var/lib/dpkg/lock-frontend apt-get update -o DPkg::Lock::Timeout=600 -o APT::Update::Error-Mode=any"), "the refresh holds the lock and fails on any source");
    assert.ok(calls.includes(`sudo -n env LC_ALL=C LANG=C LANGUAGE=C DEBIAN_FRONTEND=noninteractive apt-get --print-uris install --only-upgrade -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ${LIST}`), "the estimate is for the exact list");
    assert.ok(!calls.some((c) => /dist-upgrade|do-release-upgrade|\bupgrade$/.test(c) && !c.startsWith("apt-get -s")), "never a bare upgrade");
    const firstStart = calls.findIndex((c) => c.startsWith("systemctl show --timestamp=utc -p ActiveEnterTimestamp"));
    assert.ok(firstStart >= 0 && firstStart < inst, "every unit's start time is read before the install, so a maintainer script's restart is named");
  });

  await step("a read that fails after the install is a note on a patch that ran, never a refusal that says nothing was installed", async () => {
    const h = fakeHost({ unitsFailAfterInstall: true });
    const s = service(h);
    const check = (await s.call("POST", "/check", { name: "vm-one" })).body;
    const out = (await s.run({ action: "patch", mode: "security", hash: check.plan.security.hash, fingerprint: PIN })).outcome;
    assert.equal(out.ok, true, out.text);
    assert.deepEqual(out.installed, ["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]);
    assert.match(out.text, /could not be read afterwards/);
    assert.equal(realInstalls(h).length, 1);
  });

  await step("a run is idempotent by its id: asking again returns the record and runs nothing twice", async () => {
    const h = fakeHost();
    const s = service(h);
    const first = await s.run({ id: "same-run-id-1", action: "patch", mode: "security" });
    const before = h.read().length;
    const again = await s.call("POST", "/runs", { id: "same-run-id-1", machine: "vm-one", action: "patch", mode: "security", hash: listHash(["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]), fingerprint: PIN });
    assert.equal(again.body.state, "done");
    assert.deepEqual(again.body.outcome, first.outcome);
    assert.equal(h.read().length, before);
  });
});

test("a patch is refused, deferred or left alone before anything is installed: unattended-upgrades on, a moved set, a missing binding, a shut window, another host key, a plan outside the list, a broken dpkg", async () => {
  await step("a host with unattended-upgrades on is left to it: nothing is installed, and the report says why", async () => {
    const h = fakeHost({ ua: "enabled" });
    const out = (await service(h).run({ action: "patch", mode: "security" })).outcome;
    assert.equal(out.ok, true, "staying out of its way is the correct outcome, not a failure");
    assert.match(out.text, /unattended-upgrades is on/);
    assert.equal(realInstalls(h).length, 0, "never an install beside unattended-upgrades");
  });

  await step("a set that moved since the caller read it is refused before anything is installed", async () => {
    const h = fakeHost();
    const out = (await service(h).run({ action: "patch", mode: "security", hash: listHash(["libc6=2.39-0ubuntu8.5"]) })).outcome;
    assert.equal(out.ok, false);
    assert.equal(out.refused, "stale");
    assert.match(out.text, /package set changed/);
    assert.equal(realInstalls(h).length, 0);
  });

  await step("a run must name what the check showed: a patch its hash and host key, a reboot its pending id and host key", async () => {
    const h = fakeHost();
    const s = service(h);
    const base = { id: "run-dddddddd", machine: "vm-one" };
    const hash = listHash(["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"]);
    for (const body of [
      { ...base, action: "patch", mode: "security", fingerprint: PIN },
      { ...base, action: "patch", mode: "security", hash },
      { ...base, action: "reboot", fingerprint: PIN },
      { ...base, action: "reboot", pending_id: pendingId(REBOOT_STATE) },
    ]) assert.equal((await s.call("POST", "/runs", body)).status, 400, JSON.stringify(body));
    assert.equal(h.read().length, 0, "no host was reached");
  });

  await step("a scheduled security patch rechecks the quiet window when it runs, and is deferred outside it", async () => {
    const h = fakeHost();
    const now = new Date();
    const at = (plus: number) => { const t = new Date(now.getTime() + plus * 60_000); return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`; };
    const s = service(h, [{ ...ONE, quiet_start: at(120), quiet_end: at(180) }]);
    const out = (await s.run({ action: "patch", mode: "security", windowed: true })).outcome;
    assert.equal(out.refused, "deferred");
    assert.equal(realInstalls(h).length, 0);
    assert.ok(!h.read().some((c) => /apt-get update/.test(c.cmd)), "outside the window nothing on the host is touched, not even the refresh");
    // The owner's own patch (not windowed) is not held to the window.
    assert.equal((await s.run({ action: "patch", mode: "security" })).outcome.ok, true);
    // A scheduled full patch is held to it as well.
    const full = (await s.run({ action: "patch", mode: "full", windowed: true })).outcome;
    assert.equal(full.refused, "deferred");
  });

  await step("a window that closes after the refresh and before the install defers the install", async () => {
    const h = fakeHost();
    const keys = new KeyFiles(join(h.root, "data"));
    keys.set("vm-one-key", KEY);
    const m = readMachines(JSON.stringify([ONE])).machines[0]!;
    const target = { name: m.name, address: m.address, port: m.port, user: m.user, key: m.key, expected_fingerprint: "" };
    const out = await withConnection(h.transport, target, keys.keysFor(m.key), (c, pin) => runPatch(c, m, { mode: "security", fingerprint: pin.fingerprint, windowOpen: () => false }));
    assert.equal(out.refused, "deferred");
    assert.equal(out.ok, false);
    assert.equal(realInstalls(h).length, 0);
    assert.ok(h.read().some((c) => /apt-get update/.test(c.cmd)), "the refresh did run first");
  });

  await step("a patch that names another host key refuses before anything is installed", async () => {
    const h = fakeHost();
    const out = (await service(h).run({ action: "patch", mode: "security", fingerprint: `SHA256:${"Z".repeat(43)}` })).outcome;
    assert.equal(out.ok, false);
    assert.equal(out.refused, "host-key-changed");
    assert.equal(realInstalls(h).length, 0, "nothing is installed on a host whose identity changed");
  });

  await step("a plan the exact-list simulation says changes something outside the list is refused, and the install never runs", async () => {
    const h = fakeHost({ simulate: "The following NEW packages will be installed:\n  libssl3t64\n0 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.\nInst libssl3t64 (3.0.13 Ubuntu:24.04/noble [amd64])" });
    const out = (await service(h).run({ action: "patch", mode: "security" })).outcome;
    assert.equal(out.ok, false);
    assert.match(out.text, /libssl3t64 would be installed/);
    assert.equal(realInstalls(h).length, 0);
  });

  await step("a broken dpkg state is named and nothing is installed", async () => {
    const h = fakeHost({ audit: "The following packages have been unpacked but not yet configured:\n  libc6\n" });
    const out = (await service(h).run({ action: "patch", mode: "security" })).outcome;
    assert.equal(out.ok, false);
    assert.match(out.text, /interrupted run/);
    assert.equal(realInstalls(h).length, 0);
  });
});

test("a reboot refuses a changed pending state, a shut window and a held dpkg lock, and waits for a patch on the same machine", async () => {
  await step("a reboot bound to another pending state is refused before rebooting", async () => {
    const h = fakeHost();
    const out = (await service(h).run({ action: "reboot", pending_id: pendingId({ ...REBOOT_STATE, boot_id: "another" }) })).outcome;
    assert.equal(out.ok, false);
    assert.equal(out.refused, "pending-changed");
    assert.equal(rebooted(h), false);
  });

  await step("a reboot that names another host key is refused before rebooting", async () => {
    const h = fakeHost();
    const out = (await service(h).run({ action: "reboot", fingerprint: `SHA256:${"B".repeat(43)}` })).outcome;
    assert.equal(out.ok, false);
    assert.equal(out.refused, "host-key-changed");
    assert.equal(rebooted(h), false);
  });

  await step("a reboot outside the quiet window touches nothing and says it is deferred, naming the pending id to resume", async () => {
    const h = fakeHost();
    const now = new Date();
    const at = (plus: number) => { const t = new Date(now.getTime() + plus * 60_000); return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`; };
    const out = (await service(h, [{ ...ONE, quiet_start: at(120), quiet_end: at(180) }]).run({ action: "reboot" })).outcome;
    assert.equal(out.ok, false);
    assert.equal(out.refused, "deferred");
    assert.equal(out.pending_id, pendingId(REBOOT_STATE));
    assert.equal(rebooted(h), false);
  });

  await step("a package writer holding the dpkg lock refuses the reboot instead of reading a stale state", async () => {
    const h = fakeHost({ lockBusy: true });
    const out = (await service(h, [{ ...ONE, quiet_start: "00:00", quiet_end: "00:00" }]).run({ action: "reboot" })).outcome;
    assert.equal(out.ok, false);
    assert.equal(out.refused, "package-manager-busy");
    assert.equal(rebooted(h), false);
  });

  await step("a patch and a reboot for one machine do not overlap: the reboot waits for the patch's connection to close", async () => {
    const h = fakeHost();
    const s = service(h, [{ ...ONE, quiet_start: "00:00", quiet_end: "00:00" }]);
    const a = s.run({ id: "run-aaaaaaaa", action: "patch", mode: "security" });
    const b = s.run({ id: "run-bbbbbbbb", action: "reboot", pending_id: "0".repeat(64) });
    const [patch, reboot] = await Promise.all([a, b]);
    assert.equal(patch.outcome.ok, true, patch.outcome.text);
    assert.equal(reboot.outcome.refused, "pending-changed");
    const calls = h.read().map((c) => c.cmd);
    const install = calls.findIndex((c) => c.startsWith(`${INSTALL} --only-upgrade`));
    assert.ok(install >= 0 && calls.lastIndexOf("uname -r") > install, "the reboot's reads happened after the patch's install");
  });
});

test("no request carries a command, keys are set and cleared by name, and a re-pin writes only the fingerprint the owner was shown", async () => {
  await step("no request carries a command: unknown fields and wrong shapes are refused before a host is reached", async () => {
    const h = fakeHost();
    const s = service(h);
    const base = { id: "run-cccccccc", machine: "vm-one" };
    for (const body of [
      { ...base, action: "patch", mode: "security", command: "rm -rf /" },
      { ...base, action: "exec" },
      { ...base, action: "patch", mode: "dist-upgrade" },
      { ...base, action: "reboot", mode: "security" },
      { ...base, action: "patch", mode: "security", hash: "not-a-hash" },
      { ...base, machine: "vm-one; id", action: "reboot" },
    ]) {
      assert.equal((await s.call("POST", "/runs", body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await s.call("POST", "/check", { name: "vm-one", command: "id" })).status, 400);
    assert.equal((await s.call("POST", "/exec", { command: "id" })).status, 404);
    assert.equal((await s.call("POST", "/runs", "not json")).status, 400);
    assert.equal(h.read().length, 0, "no host was reached");
  });

  await step("the owner's keys replace the service's set; one that is no key is refused by name and its text is never returned", async () => {
    const h = fakeHost();
    const s = service(h, [ONE], false);
    assert.equal((await s.call("GET", "/machines")).body.keys.length, 0);
    assert.equal((await s.call("PUT", "/keys", "not json")).status, 400);
    assert.equal((await s.call("PUT", "/keys", "")).status, 400, "an empty body never clears the keys");
    assert.equal((await s.call("PUT", "/keys", JSON.stringify({ a: 1 }))).status, 400);
    const set = await s.call("PUT", "/keys", JSON.stringify({ "vm-one-key": KEY, spare: "not a key" }));
    assert.equal(set.status, 200);
    assert.deepEqual(set.body.refused.map((x: { key: string }) => x.key), ["spare"]);
    assert.ok(!JSON.stringify(set.body).includes("PRIVATE KEY"), "a key is never returned");
    assert.deepEqual((await s.call("GET", "/machines")).body.keys, ["vm-one-key"]);
    assert.equal((await s.call("PUT", "/keys", "{}")).status, 200);
    assert.deepEqual((await s.call("GET", "/machines")).body.keys, []);
  });

  await step("the re-pin writes the pin only when the host presents the fingerprint the owner was shown", async () => {
    const h = fakeHost();
    const s = service(h);
    const wrong = await s.call("POST", "/repin", { machine: "vm-one", fingerprint: `SHA256:${"C".repeat(43)}` });
    assert.equal(wrong.status, 409);
    assert.match(wrong.body.error, /nothing was re-pinned/);
    const ok = await s.call("POST", "/repin", { machine: "vm-one", fingerprint: PIN });
    assert.deepEqual(ok.body, { fingerprint: PIN });
  });
});

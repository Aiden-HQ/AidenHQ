// The status row and the read pass that fills it: a sanitized row per machine, built from a recorded read, with no
// address, user name, key or package list. The check that fills it is driven end to end in api.test.ts.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(180_000);
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDf, rowOf, stateOfError } from "../src/status.ts";
import { parseOsRelease, readoutFrom } from "../src/apt.ts";
import type { Machine } from "../src/config.ts";
import { HostKeyChanged } from "../src/ssh.ts";

const dir = fileURLToPath(new URL("./fixtures/", import.meta.url));
// As in ssh.test.ts: the banner is assembled at run time so no literal here is a key-shaped string.
const PEM_HEAD = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ");
const PEM_END = ["-----END", "OPENSSH", "PRIVATE KEY-----"].join(" ");
const KEY = `${PEM_HEAD}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB\n${PEM_END}\n`;

/** A fixture's `### <command>` sections, as the host printed each one. */
function sections(name: string) {
  const parts = new Map<string, string>();
  let key = "";
  for (const line of readFileSync(join(dir, `${name}.txt`), "utf8").split("\n")) {
    const m = /^### (.*)$/.exec(line);
    if (m) { key = m[1]!; parts.set(key, ""); continue; }
    if (key) parts.set(key, `${parts.get(key)}${line}\n`);
  }
  return (k: string) => (parts.get(k) ?? "").trim();
}

const machine: Machine = { name: "vm-one", address: "vm-one", port: 22, user: "user", key: "vm-one-key", enabled: true, expected_fingerprint: "", security_minutes: 60, weekly_day: "mon", weekly_time: "03:00", reboot_policy: "auto", quiet_start: "03:00", quiet_end: "05:00" };

test("df -Pk is read per mount, in GB, and a mount the host did not answer stays null", () => {
  const text = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 41152736 1234 18432000 7% /\ntmpfs 65536 0 65536 0% /run\n/dev/vda2 523248 100 430080 1% /boot\n";
  assert.deepEqual(parseDf(text), { root_free_gb: 17.58, boot_free_gb: 0.41 });
  assert.deepEqual(parseDf(""), { root_free_gb: null, boot_free_gb: null });
});

test("a successful check's row carries counts, disk and the time, and no package list or key", () => {
  const g = sections("ubuntu-lts");
  const ok = { ok: true as const, readout: readoutFrom({ os: parseOsRelease(g("os-release")), policy: g("apt-cache policy"), simulated: g("apt-get -s upgrade"), holds: g("apt-mark showhold"), units: g("systemctl list-units --type=service --state=running --no-legend --plain"), rebootRequired: true, freeRootGb: 18.4, freeBootGb: 0.42, bootId: g("boot id"), unattendedUpgrades: true, securityStatus: g("ubuntu-security-status --format json") }) };
  const row = rowOf(machine, ok, "2026-11-27T10:00:00Z");
  assert.deepEqual(row, { name: "vm-one", distro: "Ubuntu 24.04.3", state: "ok", pending: 3, security: 3, security_known: true, reboot_needed: true, disk: { root_free_gb: 18.4, boot_free_gb: 0.42 }, updated_at: "2026-11-27T10:00:00Z" });
  const text = JSON.stringify(row);
  for (const secret of ["vm-one-key", "user", "PRIVATE KEY", "libc6", "openssl"]) assert.ok(!text.includes(secret), `the row never carries ${secret}`);
});

test("a changed host key's row keeps the fingerprint the host presented, which is what the page offers to re-pin", () => {
  const seen = "SHA256:" + "B".repeat(43);
  const row = rowOf(machine, { ok: false, state: "host-key-changed", detail: `the host key of vm-one changed since it was pinned (pinned SHA256:${"A".repeat(43)}, host presented ${seen}): nothing ran` }, "2026-11-27T10:00:00Z");
  assert.equal(row.fingerprint, seen, "the row names the presented key, not the pin");
  // The real error carries the key as a field, so a long machine name in the message can never truncate it away.
  const err = new HostKeyChanged("a".repeat(250), "SHA256:" + "A".repeat(43), seen);
  assert.equal(rowOf(machine, { ...stateOfError(err) }, "2026-11-27T10:00:00Z").fingerprint, seen);
});

test("a failure's row keeps the state and says nothing else", () => {
  const row = rowOf(machine, { ok: false, state: "host-key-changed", detail: "the host key of vm-one changed" }, "2026-11-27T10:00:00Z");
  assert.deepEqual(row, { name: "vm-one", distro: null, state: "host-key-changed", pending: null, security: null, security_known: null, reboot_needed: null, disk: null, updated_at: "2026-11-27T10:00:00Z" });
});

test("each transport failure maps to its own plain state", () => {
  assert.equal(stateOfError(Object.assign(new Error("x"), { name: "HostKeyChanged" })).state, "host-key-changed");
  assert.equal(stateOfError(new Error("vm-one: login refused (the key is not accepted for that user)")).state, "login-refused");
  assert.equal(stateOfError(new Error("vm-one: no-passwordless-sudo (apt needs a password sudo will not get)")).state, "no-passwordless-sudo");
  assert.equal(stateOfError(new Error("vm-one: unreachable")).state, "unreachable");
  assert.equal(stateOfError(new Error("vm-one: something else")).state, "failed");
});

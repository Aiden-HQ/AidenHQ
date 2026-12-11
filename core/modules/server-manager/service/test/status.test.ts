// The transport failures a status row names, and the one fact the page needs from a changed host key. The check that fills the
// row, with its disk and counts and no key, is driven end to end in api.test.ts.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(180_000);
import assert from "node:assert/strict";
import { rowOf, stateOfError } from "../src/status.ts";
import type { Machine } from "../src/config.ts";
import { HostKeyChanged } from "../src/ssh.ts";

const machine: Machine = { name: "vm-one", address: "vm-one", port: 22, user: "user", key: "vm-one-key", enabled: true, expected_fingerprint: "", security_minutes: 60, weekly_day: "mon", weekly_time: "03:00", reboot_policy: "auto", quiet_start: "03:00", quiet_end: "05:00" };

test("a changed host key's row keeps the fingerprint the host presented, which is what the page offers to re-pin", () => {
  const seen = "SHA256:" + "B".repeat(43);
  const row = rowOf(machine, { ok: false, state: "host-key-changed", detail: `the host key of vm-one changed since it was pinned (pinned SHA256:${"A".repeat(43)}, host presented ${seen}): nothing ran` }, "2026-11-27T10:00:00Z");
  assert.equal(row.fingerprint, seen, "the row names the presented key, not the pin");
  // The real error carries the key as a field, so a long machine name in the message can never truncate it away.
  const err = new HostKeyChanged("a".repeat(250), "SHA256:" + "A".repeat(43), seen);
  assert.equal(rowOf(machine, { ...stateOfError(err) }, "2026-11-27T10:00:00Z").fingerprint, seen);
});

for (const [error, state] of [
  [Object.assign(new Error("x"), { name: "HostKeyChanged" }), "host-key-changed"],
  [new Error("vm-one: login refused (the key is not accepted for that user)"), "login-refused"],
  [new Error("vm-one: no-passwordless-sudo (apt needs a password sudo will not get)"), "no-passwordless-sudo"],
  [new Error("vm-one: unreachable"), "unreachable"],
  [new Error("vm-one: something else"), "failed"],
] as const) {
  test(`a transport failure reading "${error.message.slice(0, 30)}" maps to the plain state ${state}`, () => {
    assert.equal(stateOfError(error).state, state);
  });
}

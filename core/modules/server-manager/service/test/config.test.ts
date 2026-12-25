// settings.servers_machines as the service, the page and the validate hook read it: an entry's defaults, the shape each
// field must keep, and a bad entry never reaching a run. Names here are stand-ins; the module holds no address, user or key.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(180_000);
import assert from "node:assert/strict";
import { entryProblems, listProblems, readMachines, withDefaults, DEFAULTS } from "../src/config.ts";

const entry = { name: "vm-one", address: "vm-one", user: "user", key: "vm-one-key" };

test("a minimal entry takes every default, and an entry's own values win over them", () => {
  const { machines, problems } = readMachines(JSON.stringify([entry]));
  assert.deepEqual(problems, []);
  assert.equal(machines.length, 1);
  assert.deepEqual(machines[0], { ...DEFAULTS, ...entry });
  assert.deepEqual([machines[0]!.port, machines[0]!.enabled, machines[0]!.security_minutes, machines[0]!.reboot_policy, machines[0]!.quiet_start, machines[0]!.quiet_end], [22, true, 60, "auto", "03:00", "05:00"]);
  const own = readMachines(JSON.stringify([{ ...entry, port: 2222, enabled: false, reboot_policy: "ask", quiet_start: "23:00", quiet_end: "01:00" }])).machines[0]!;
  assert.deepEqual([own.port, own.enabled, own.reboot_policy, own.quiet_start, own.quiet_end], [2222, false, "ask", "23:00", "01:00"]);
  assert.equal(withDefaults({ ...entry, port: 2200 }).port, 2200);
});

// What the page, the validate hook and a run each read from one list, by the field a problem names.
const BAD_FIELDS = { name: "VM One", port: 0, address: "user@vm/one", user: "1x", key: "k k", security_minutes: 5, weekly_day: "funday", reboot_policy: "maybe", quiet_start: "3am", expected_fingerprint: "md5" };
const cases: { name: string; problems: () => { field: string; message: string }[]; fields: string[]; message?: RegExp }[] = [
  { name: "every field's shape is checked, and the error names the entry and the field", problems: () => entryProblems({ ...entry, ...BAD_FIELDS }, "servers_machines[2]"), fields: Object.keys(BAD_FIELDS).map((f) => `servers_machines[2].${f}`) },
  { name: "an unknown field is refused", problems: () => entryProblems({ ...entry, nope: 1 }, "x"), fields: ["x.nope"] },
  { name: "a missing required field is refused", problems: () => entryProblems({ name: "vm-one", address: "vm-one", user: "user" }, "x"), fields: ["x.key"] },
  { name: "a name listed twice is refused", problems: () => listProblems([entry, { ...entry, address: "vm-one-b" }]), fields: ["servers_machines[1].name"], message: /twice/ },
  { name: "a list that isn't JSON reads as no machines, with the reason", problems: () => readMachines("{not json").problems, fields: ["servers_machines"] },
  { name: "a bad entry is named by its field and left out of the machines", problems: () => readMachines(JSON.stringify([entry, { ...entry, name: "vm-two", port: 70000 }])).problems, fields: ["servers_machines[1].port"] },
];
for (const c of cases) {
  test(c.name, () => {
    const got = c.problems();
    assert.deepEqual(got.map((p) => p.field).sort(), [...c.fields].sort());
    if (c.message) assert.match(got[0]!.message, c.message);
  });
}

test("a bad entry or a bad list yields no machines: a run never acts on a machine the list got wrong", () => {
  assert.deepEqual(readMachines("{not json").machines, []);
  assert.deepEqual(readMachines("[]").machines, []);
  assert.deepEqual(readMachines(JSON.stringify([entry, { ...entry, name: "vm-two", port: 70000 }])).machines.map((m) => m.name), ["vm-one"]);
});

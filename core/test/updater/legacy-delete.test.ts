// `good` deletes legacy's unit files: a template whose instances were not recorded (none ran when `checked` looked) goes too,
// with the links its enabled instances left in `.wants` folders.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { legacyHost, type Exec } from "../../src/updater/index.ts";

test("deleting legacy removes a CI runner template no recorded instance named, and its enabled instances' links", async () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
  const home = mkdtempSync(join(tmpdir(), "legacy-home-"));
  const units = join(home, ".config", "systemd", "user");
  const wants = join(units, "default.target.wants");
  mkdirSync(wants, { recursive: true });
  writeFileSync(join(units, "aidenhq-ci-runner@.service"), "[Service]\n");
  writeFileSync(join(units, "aidenhq-kernel.service"), "[Service]\n");
  symlinkSync(join(units, "aidenhq-ci-runner@.service"), join(wants, "aidenhq-ci-runner@1.service"));
  symlinkSync(join(units, "aidenhq-kernel.service"), join(wants, "other.service"));
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0] === "id") return ok("u\n");
    if (argv[0] === "getent") return ok(`u:x:1000:1000::${home}:/bin/sh\n`);
    const user = argv.includes("--user");
    if (argv.includes("list-unit-files")) return ok(user ? "aidenhq-ci-runner@.service disabled -\naidenhq-kernel.service enabled -\n" : "");
    return ok();
  };
  const host = legacyHost({ root, exec, sleep: async () => undefined });
  await host.delete({ units: [{ name: "aidenhq-kernel.service", scope: "user", enabled: true, active: false }], containers: [] });
  expect(existsSync(join(units, "aidenhq-ci-runner@.service"))).toBe(false);
  expect(existsSync(join(units, "aidenhq-kernel.service"))).toBe(false);
  expect(() => lstatSync(join(wants, "aidenhq-ci-runner@1.service"))).toThrow();
  // Another unit's link stays.
  expect(lstatSync(join(wants, "other.service")).isSymbolicLink()).toBe(true);
  expect(calls.some((c) => c.includes("daemon-reload"))).toBe(true);
});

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

test("deleting legacy clears the failed state of its units that are gone (a killed runner stays loaded as not-found failed) and removes drop-in folders", async () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
  const home = mkdtempSync(join(tmpdir(), "legacy-home-"));
  const units = join(home, ".config", "systemd", "user");
  mkdirSync(join(units, "aidenhq-ci-runner@.service.d"), { recursive: true });
  mkdirSync(join(units, "aidenhq-ci-runner@2.service.d"), { recursive: true });
  writeFileSync(join(units, "aidenhq-ci-runner@.service.d", "restart.conf"), "[Service]\nRestartSec=1\n");
  writeFileSync(join(units, "aidenhq-ci-runner@.service"), "[Service]\n");
  const world = (resetWorks: boolean) => {
    const calls: string[][] = [];
    let reloaded = false;
    let cleared = false;
    const exec: Exec = async (argv) => {
      calls.push(argv);
      const ok = (out = "") => ({ code: 0, out, err: "" });
      if (argv[0] === "id") return ok("u\n");
      if (argv[0] === "getent") return ok(`u:x:1000:1000::${home}:/bin/sh\n`);
      const user = argv.includes("--user");
      if (argv.includes("daemon-reload") && user) reloaded = true;
      if (argv.includes("reset-failed")) {
        cleared = resetWorks;
        return { code: resetWorks ? 0 : 1, out: "", err: "" };
      }
      if (argv.includes("list-unit-files")) return ok(user && !reloaded ? "aidenhq-ci-runner@.service disabled -\n" : "");
      // Once the file is gone systemd still lists the instances that failed, until they are reset.
      if (argv.includes("list-units")) return ok(user && reloaded && !cleared ? "aidenhq-ci-runner@1.service not-found failed failed x\naidenhq-ci-runner@Aiden-HQ-2.service not-found failed failed x\naidenhq-updater.service loaded active running x\n" : "");
      return ok();
    };
    return { calls, host: legacyHost({ root, exec, sleep: async () => undefined }) };
  };
  // A reset that fails and leaves them failed is an error, not a silent good.
  await expect(world(false).host.delete({ units: [{ name: "aidenhq-ci-runner@2.service", scope: "user", enabled: false, active: false }], containers: [] })).rejects.toThrow("still failed");
  const { calls, host } = world(true);
  await host.delete({ units: [{ name: "aidenhq-ci-runner@2.service", scope: "user", enabled: false, active: false }], containers: [] });
  expect(existsSync(join(units, "aidenhq-ci-runner@.service.d"))).toBe(false);
  expect(existsSync(join(units, "aidenhq-ci-runner@2.service.d"))).toBe(false);
  const reset = calls.filter((c) => c.includes("reset-failed"));
  // The retired units only: the updater (kept) is never named.
  expect(reset.map((c) => c.slice(c.indexOf("reset-failed") + 1))).toEqual([["aidenhq-ci-runner@1.service", "aidenhq-ci-runner@Aiden-HQ-2.service"]]);
});

test("the units checked records include the legacy installer's prune-runs timer, so the cutover stops and deletes it", async () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-root-"));
  const home = mkdtempSync(join(tmpdir(), "legacy-home-"));
  const exec: Exec = async (argv) => {
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0] === "id") return ok("u\n");
    if (argv[0] === "getent") return ok(`u:x:1000:1000::${home}:/bin/sh\n`);
    const user = argv.includes("--user");
    // systemctl answers only for the patterns it is asked about, as it does on a host.
    if (user && argv.includes("list-unit-files") && argv.includes("prune-runs*")) return ok("prune-runs.timer enabled -\nprune-runs.service static -\n");
    return ok();
  };
  const names = (await legacyHost({ root, exec, sleep: async () => undefined }).units()).map((u) => u.name);
  expect(names).toEqual(expect.arrayContaining(["prune-runs.timer", "prune-runs.service"]));
});

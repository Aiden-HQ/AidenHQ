import { expect, test } from "bun:test";
import { bootStages } from "../../src/lifecycle/kernel.ts";

test("the boot log names each stage with the time it took, and the total", () => {
  let t = 1000;
  const boot = bootStages(() => t, () => 250);
  t += 40;
  boot.lap("vault");
  t += 5_100;
  boot.lap("core and modules");
  expect(boot.summary()).toBe("5390 ms (process 250, vault 40, core and modules 5100)");
});

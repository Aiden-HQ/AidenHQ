import { expect, test } from "bun:test";
import { computersMaxOf } from "../../src/runtime/index.ts";

const GiB = 1024 ** 3;

test("the default computers_max is the smaller of the RAM bound and the host's usable vCPUs, within 4 to 64", () => {
  expect(computersMaxOf(undefined, 23 * GiB, 8)).toBe(8);
  expect(computersMaxOf(undefined, 8 * GiB, 16)).toBe(5);
  expect(computersMaxOf(undefined, 64 * GiB, 2)).toBe(4);
  expect(computersMaxOf(undefined, 64 * GiB, 64)).toBe(42);
});

test("a saved computers_max is kept (within 64) whatever the host, and an invalid one falls back to the default", () => {
  expect([computersMaxOf(7, 8 * GiB, 2), computersMaxOf(100, 23 * GiB, 8)]).toEqual([7, 64]);
  expect([computersMaxOf(2.5, 23 * GiB, 8), computersMaxOf(0, 23 * GiB, 8)]).toEqual([8, 8]);
});

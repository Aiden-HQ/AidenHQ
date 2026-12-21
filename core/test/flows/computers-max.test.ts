import { expect, test } from "bun:test";
import { computersMaxOf } from "../../src/runtime/index.ts";

const GiB = 1024 ** 3;

test("the default computers_max is the smaller of the RAM bound (one GiB kept for the kernel and Postgres) and the usable vCPUs, within 1 to 64", () => {
  expect(computersMaxOf(undefined, 23 * GiB, 8)).toBe(8);
  expect(computersMaxOf(undefined, 8 * GiB, 16)).toBe(4);
  expect(computersMaxOf(undefined, 64 * GiB, 2)).toBe(2);
  expect(computersMaxOf(undefined, 64 * GiB, 64)).toBe(42);
});

test("small hosts get a right-sized capacity, never zero", () => {
  // vCPU / GiB, as the review named the hosts.
  expect([computersMaxOf(undefined, 4 * GiB, 2), computersMaxOf(undefined, 8 * GiB, 4), computersMaxOf(undefined, 16 * GiB, 8), computersMaxOf(undefined, 16 * GiB, 16), computersMaxOf(undefined, 2 * GiB, 1)]).toEqual([2, 4, 8, 10, 1]);
});

test("a saved computers_max is kept (within 64) whatever the host, and an invalid one falls back to the default", () => {
  expect([computersMaxOf(7, 8 * GiB, 2), computersMaxOf(100, 23 * GiB, 8)]).toEqual([7, 64]);
  expect([computersMaxOf(2.5, 23 * GiB, 8), computersMaxOf(0, 23 * GiB, 8)]).toEqual([8, 8]);
});

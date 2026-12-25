import { expect, test } from "bun:test";
import { backoff, retryAfterMs } from "../src/retry.ts";

const at = Date.parse("2030-06-01T00:00:00Z");

test("Retry-After is read in any header case, as seconds or an HTTP date, and is unset when absent or unreadable", () => {
  const table: [Record<string, string>, number | undefined][] = [
    [{ "retry-after": "7" }, 7000],
    [{ "Retry-After": "7" }, 7000],
    [{ "RETRY-AFTER": "Sat, 01 Jun 2030 00:00:20 GMT" }, 20_000],
    [{ "retry-after": "Fri, 31 May 2030 23:59:00 GMT" }, 0],
    [{}, undefined],
    [{ "retry-after": "soon" }, undefined],
    [{ "retry-after": "Sunday, 01-Jun-30 00:00:20 GMT" }, 20_000],
    [{ "retry-after": "Sat, 01 Xxx 2030 00:00:20 GMT" }, undefined],
    [{ "retry-after": "2099-01-01" }, undefined],
  ];
  for (const [headers, ms] of table) expect(retryAfterMs(headers, at)).toBe(ms);
});

test("backoff doubles from its first wait and stops at its cap", () => {
  const o = { firstMs: 1000, maxMs: 60_000 };
  expect([0, 1, 2, 5, 6, 40].map((n) => backoff(n, o))).toEqual([1000, 2000, 4000, 32_000, 60_000, 60_000]);
});

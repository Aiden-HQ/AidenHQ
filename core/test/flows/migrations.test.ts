import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";

// Two open PRs each take the next free number, pass on their own, and break main once both merge (0079 and 0094 did).
// A UTC timestamp prefix cannot collide: the numbered files are frozen at 0096 and every new one is `YYYYMMDDHHMM_name.sql`.
const files = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql"));
const legacy = files.filter((f) => /^\d{4}_/.test(f)).sort();

// The numbered files are frozen: this count and last number change only if someone adds one.
test("no new numbered migration", () => {
  expect([legacy.length, legacy.at(-1)?.slice(0, 4)]).toEqual([60, "0096"]);
});

test("every other migration is YYYYMMDDHHMM_name.sql with a real UTC minute", () => {
  const bad = files.filter((f) => {
    if (legacy.includes(f)) return false;
    if (!/^\d{12}_[a-z0-9_]+\.sql$/.test(f)) return true;
    const t = new Date(Date.UTC(+f.slice(0, 4), +f.slice(4, 6) - 1, +f.slice(6, 8), +f.slice(8, 10), +f.slice(10, 12)));
    return t.toISOString().slice(0, 16).replace(/\D/g, "") !== f.slice(0, 12);
  });
  expect(bad).toEqual([]);
});

test("no two numbered migrations share a number", () => {
  expect(new Set(legacy.map((f) => f.slice(0, 4))).size).toBe(legacy.length);
});

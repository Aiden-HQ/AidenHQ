import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";

// Two open PRs that each took the next free number passed on their own and broke main once both merged (0079 and 0094 did).
// A UTC timestamp prefix cannot collide. The baseline (ADR 0031) is the one numbered file and sorts before every other.
const files = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();

test("the baseline is the first and only numbered migration", () => {
  expect(files[0]).toBe(BASELINE_MIGRATION);
  expect(files.filter((f) => /^\d{4}_/.test(f))).toEqual([BASELINE_MIGRATION]);
});

test("every other migration is YYYYMMDDHHMM_name.sql with a real UTC minute", () => {
  const bad = files.filter((f) => {
    if (f === BASELINE_MIGRATION) return false;
    if (!/^\d{12}_[a-z0-9_]+\.sql$/.test(f)) return true;
    const t = new Date(Date.UTC(+f.slice(0, 4), +f.slice(4, 6) - 1, +f.slice(6, 8), +f.slice(8, 10), +f.slice(10, 12)));
    return t.toISOString().slice(0, 16).replace(/\D/g, "") !== f.slice(0, 12);
  });
  expect(bad).toEqual([]);
});

import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";

// Two open PRs each take the next free number, pass on their own, and break main once both merge (0079 and 0094 did).
// A UTC timestamp prefix cannot collide: the numbered files are frozen at 0096 and every new one is `YYYYMMDDHHMM_name.sql`.
const files = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql"));
const LEGACY_LAST = 96;

test("a new migration is named with a UTC timestamp, not the next number", () => {
  const bad = files.filter((f) => {
    if (/^\d{4}_[a-z0-9_]+\.sql$/.test(f)) return Number(f.slice(0, 4)) > LEGACY_LAST;
    if (!/^\d{12}_[a-z0-9_]+\.sql$/.test(f)) return true;
    const t = new Date(Date.UTC(+f.slice(0, 4), +f.slice(4, 6) - 1, +f.slice(6, 8), +f.slice(8, 10), +f.slice(10, 12)));
    return t.toISOString().slice(0, 16).replace(/\D/g, "") !== f.slice(0, 12);
  });
  expect(bad).toEqual([]);
});

test("no two migrations share a prefix", () => {
  const seen = new Map<string, string[]>();
  for (const f of files) seen.set(f.slice(0, f.indexOf("_")), [...(seen.get(f.slice(0, f.indexOf("_"))) ?? []), f]);
  expect([...seen.values()].filter((fs) => fs.length > 1)).toEqual([]);
});

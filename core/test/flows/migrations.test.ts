import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";

// Two open PRs can each add the next free number and pass on their own; once both merge, the runner refuses to start.
// This check fails the second PR's CI as soon as it merges main in, naming both files.
test("no two migrations share a number", () => {
  const files = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql"));
  const byNumber = new Map<string, string[]>();
  for (const f of files) {
    expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    const n = f.slice(0, 4);
    byNumber.set(n, [...(byNumber.get(n) ?? []), f]);
  }
  expect([...byNumber.values()].filter((fs) => fs.length > 1)).toEqual([]);
});

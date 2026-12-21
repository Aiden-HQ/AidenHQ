// The pre-upgrade dump generations on plain folders (no Postgres): how many are kept, in what order, and what a crash or an older
// updater leaves behind.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP, adopt, generationIn, listGenerations, newGeneration, publish, retained, sweep } from "../../src/updater/index.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const folder = () => { const r = mkdtempSync(join(tmpdir(), "gens-")); roots.push(r); return r; };
const gens = (dir: string) => readdirSync(dir).filter((f) => f.startsWith("gen-")).sort();
/** A whole generation made at `at` (the clock is the caller's: equal and decreasing clocks must not matter). */
function make(dir: string, keep: number, at: Date, release = "core-2026.12.10") {
  const g = newGeneration(dir, at);
  mkdirSync(g.dump);
  writeFileSync(join(g.dump, "toc.dat"), "x");
  writeFileSync(g.roles, "");
  writeFileSync(g.record, JSON.stringify({ from: null, sha256: "s", release }));
  publish(dir, g, keep);
  return g.name as string;
}
const T = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, n));

test("three generations are kept; a fourth evicts the oldest; the current one is never evicted", () => {
  const d = folder();
  const [a, b, c, e] = [1, 2, 3, 4].map((n) => make(d, KEEP, T(n))) as [string, string, string, string];
  expect(retained(d)).toEqual([e, c, b]);
  expect(gens(d)).toEqual([b, c, e].sort());
  expect(existsSync(join(d, a))).toBe(false);
  expect(generationIn(d)?.name).toBe(e);
});

test("publication order is recorded: equal and decreasing clocks keep the right three", () => {
  const d = folder();
  const names = [make(d, KEEP, T(5)), make(d, KEEP, T(5)), make(d, KEEP, T(9)), make(d, KEEP, T(1)), make(d, KEEP, T(1))] as [string, string, string, string, string];
  expect(retained(d)).toEqual([names[4], names[3], names[2]]);
  expect(gens(d)).toEqual([names[2], names[3], names[4]].sort());
});

test("a dump cut short is swept, and the backup folder's retention of one keeps only the current", () => {
  const d = folder();
  make(d, KEEP, T(1));
  const cut = newGeneration(d, T(2));
  mkdirSync(cut.dump);
  sweep(d, KEEP);
  expect(existsSync(join(d, cut.name as string))).toBe(false);
  const b = folder();
  make(b, 1, T(1));
  const second = make(b, 1, T(2));
  expect(gens(b)).toEqual([second]);
});

test("an older updater reads the pointer the new code wrote, and its own publication leaves the current folder alone", () => {
  const d = folder();
  const first = make(d, KEEP, T(1));
  const second = make(d, KEEP, T(2));
  const old = readFileSync(join(d, "current"), "utf8").trim();
  expect(/^gen-[0-9A-Za-z-]+$/.test(old)).toBe(true);
  expect(old).toBe(second);
  // An older updater publishes with no list and sweeps every other generation.
  const o = newGeneration(d, T(3));
  mkdirSync(o.dump);
  writeFileSync(join(d, "current"), `${o.name}\n`);
  for (const f of [first, second]) rmSync(join(d, f), { recursive: true });
  const next = make(d, KEEP, T(4));
  expect(retained(d)).toEqual([next, o.name as string]);
  expect(existsSync(join(d, o.name as string))).toBe(true);
});

test("a crash between the list and the pointer: the unpublished head is discarded and the committed current restores", () => {
  const d = folder();
  const good = make(d, KEEP, T(1));
  const lost = newGeneration(d, T(2));
  mkdirSync(lost.dump);
  // The list was written, the pointer never was.
  writeFileSync(join(d, "generations"), `${lost.name}\n${good}\n`);
  expect(retained(d)).toEqual([good]);
  sweep(d, 1);
  expect(generationIn(d)?.name).toBe(good);
  expect(gens(d)).toEqual([good]);
});

test("a listed generation that was never published stays unrestorable after an older updater publishes past it", () => {
  const d = folder();
  const b = make(d, KEEP, T(1));
  const lost = newGeneration(d, T(2));
  mkdirSync(lost.dump);
  writeFileSync(join(d, "generations"), `${lost.name}\n${b}\n`);
  // An older updater publishes C: it moves the pointer and leaves the list alone.
  const c = newGeneration(d, T(3));
  mkdirSync(c.dump);
  writeFileSync(join(d, "current"), `${c.name}\n`);
  expect(retained(d)).toEqual([c.name as string]);
  expect(() => generationIn(d, lost.name as string)).toThrow();
});

test("a named generation restores, a bad or unknown name is refused, and the listing names each release", () => {
  const d = folder();
  const a = make(d, KEEP, T(1), "core-2026.12.10");
  const b = make(d, KEEP, T(2), "core-2026.12.11");
  expect(generationIn(d, a)?.name).toBe(a);
  expect(() => generationIn(d, "../x")).toThrow(/not a dump generation name/);
  expect(() => generationIn(d, "gen-20260101T000000Z-aaaaaaaa")).toThrow(/no retained generation/);
  // A folder a crash left before `current` switched is not published, so it cannot be named.
  const lost = newGeneration(d, T(9));
  mkdirSync(lost.dump);
  expect(() => generationIn(d, lost.name as string)).toThrow(/no retained generation/);
  expect(listGenerations(d).map((x) => x.name)).toEqual([b, a]);
  expect(listGenerations(d)[0]?.at).toMatch(/^2026-12-01T00:00:02Z$/);
});

test("adopt publishes a backup's dump as the newest generation within the cap", () => {
  const d = folder();
  const src = folder();
  const bg = make(src, 1, T(1));
  const mine = [make(d, KEEP, T(1)), make(d, KEEP, T(2)), make(d, KEEP, T(3))];
  const g = adopt(d, generationIn(src, bg)!, KEEP);
  expect(retained(d)).toEqual([g.name as string, mine[2] as string, mine[1] as string]);
});

test("the executable routes list-dumps and rejects restore-dump's other arguments before touching anything", () => {
  const run = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../../bin/updater.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
  const list = run("list-dumps");
  // Routed to the verb (a usage refusal would be 2); what it prints depends on the host's own dumps folder.
  expect(list.exitCode).not.toBe(2);
  for (const bad of [["--list"], ["--generation=gen-x"], ["--generation"], ["--generation", "--force"]]) {
    const r = run("restore-dump", ...bad);
    expect([r.exitCode, r.stderr.toString() + r.stdout.toString()]).toEqual([1, expect.stringMatching(/usage: aidenhq-updater restore-dump/)]);
  }
}, 30_000);

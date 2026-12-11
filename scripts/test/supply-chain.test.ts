// The npm 7-day rule check (modules/ci/template/.github/supply-chain/npm-age.ts): a fixture bun.lock diff, a stubbed registry and advisory API.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { goRequires, lockPackages } from "../lint/deps-advisory.ts";
import { readExceptions } from "../../core/modules/ci/template/.github/supply-chain/best-version.ts";
import { bunfigProblem, changedEntries, check, lockProblems, npmChangedEntries, parseBunLock } from "../../core/modules/ci/template/.github/supply-chain/npm-age.ts";

const now = Date.parse("2026-11-13T00:00:00Z");
const day = (n: number) => new Date(now - n * 86400000).toISOString();
const sri = (s: string) => `sha512-${s.padEnd(86, "A")}==`;
type Entry = unknown[];
const entry = (name: string, v: string, deps: Record<string, string> = {}): Entry => [`${name}@${v}`, "", { dependencies: deps }, sri(`${name}${v}`.replace(/[^A-Za-z0-9]/g, ""))];
const lock = (pkgs: Record<string, string | Entry>) => ({ lockfileVersion: 1, workspaces: { "": { name: "app" } }, packages: Object.fromEntries(Object.entries(pkgs).map(([k, v]) => [k, typeof v === "string" ? entry(k, v) : v])) });
type Registry = { time: Record<string, string>; versions: Record<string, { dist: { integrity: string } }> };
const registry: Record<string, Registry> = {
  "tiny-dep": { time: { "1.0.0": day(90), "1.0.1": day(3) }, versions: { "1.0.0": { dist: { integrity: sri("tinydep100") } }, "1.0.1": { dist: { integrity: sri("tinydep101") } } } },
  "old-dep": { time: { "2.0.0": day(10) }, versions: { "2.0.0": { dist: { integrity: sri("olddep200") } } } },
};
const advisories = { "GHSA-aaaa-bbbb-cccc": { vulnerabilities: [{ package: { ecosystem: "npm", name: "tiny-dep" }, first_patched_version: "1.0.1" }] } };
const getJson = async (url: string) => {
  const m = url.match(/registry\.npmjs\.org\/(.+)$/);
  const v = m ? registry[decodeURIComponent(m[1]!)] : Object.entries(advisories).find(([id]) => id === url.split("/").pop())?.[1];
  if (!v) throw new Error(`404 ${url}`);
  return v;
};
const run = (next: Record<string, string | Entry>, exceptions: Record<string, string>[] = []) => check({ changes: changedEntries(lock({ "tiny-dep": "1.0.0", "old-dep": "2.0.0" }), lock(next)), exceptions, getJson, now });

test("only changed entries are checked; a 3-day-old bump fails, a 10-day-old one passes", async () => {
  assert.deepEqual(await run({ "tiny-dep": "1.0.0", "old-dep": "2.0.0" }), []);
  const bad = await run({ "tiny-dep": "1.0.1", "old-dep": "2.0.0" });
  assert.equal(bad.length, 1);
  assert.match(bad[0] ?? "", /tiny-dep@1\.0\.1 .*3\.0 days/);
  assert.deepEqual(await run({ "tiny-dep": "1.0.1", "old-dep": "2.0.0" }, [{ ecosystem: "npm", package: "tiny-dep", version: "1.0.1", advisory: "GHSA-aaaa-bbbb-cccc" }]), []);
  assert.deepEqual(changedEntries(null, lock({ "old-dep": "2.0.0" })), [{ name: "old-dep", version: "2.0.0", integrity: sri("olddep200") }]);
  // Our own scope is used the same day it is published (no registry lookup).
  assert.deepEqual(await run({ "tiny-dep": "1.0.0", "old-dep": "2.0.0", "@aidenhq/sdk": "9.9.9" }), []);
});

test("the installed package is the id's, bound to the registry's integrity; other sources need a source exception", async () => {
  // An alias key installs the package its id names, and that one is checked.
  assert.match((await run({ "tiny-dep": "1.0.0", "old-dep": "2.0.0", "nice-name": entry("tiny-dep", "1.0.1") })).join(), /tiny-dep@1\.0\.1 .*3\.0 days/);
  // A lockfile naming an old version with another tarball's integrity is not the package npm serves.
  const swapped = entry("old-dep", "2.0.0"); swapped[3] = sri("evil");
  assert.match((await run({ "tiny-dep": "1.0.0", "old-dep": swapped })).join(), /integrity is not the registry's/);
  // Another registry, a git source or a range is not checkable.
  const other = entry("old-dep", "2.0.0"); other[1] = "https://evil.example/";
  for (const e of [other, ["old-dep@github:a/b#abc", {}, "abc"], entry("old-dep", "^2.0.0")]) assert.match((await run({ "tiny-dep": "1.0.0", "old-dep": e })).join(), /not checkable/);
  // A workspace inside the repo passes; one outside does not.
  assert.deepEqual(changedEntries(null, lock({ w: ["w@workspace:packages/w"] })), []);
  assert.match(changedEntries(null, lock({ w: ["w@workspace:../w"] }))[0]?.bad ?? "", /outside the repo/);
  // A bundled child is covered by its changed parent, never on its own.
  const parent = entry("tiny-dep", "1.0.1", { kid: "1.0.0" }), kid = ["kid@1.0.0", "", { bundled: true }, ""];
  assert.deepEqual(changedEntries(lock({}), lock({ "tiny-dep": parent, "tiny-dep/kid": kid })).map((c) => c.name), ["tiny-dep"]);
  assert.match(changedEntries(lock({ "tiny-dep": parent }), lock({ "tiny-dep": parent, "tiny-dep/kid": kid }))[0]?.bad ?? "", /bundled/);
});

test("lockfile and bunfig shape", () => {
  assert.deepEqual(parseBunLock('{ "lockfileVersion": 1, "a": ["x, ]", { "b": 1, }, ], }'), { lockfileVersion: 1, a: ["x, ]", { b: 1 }] });
  assert.match(lockProblems("bun.lock", '{ // c\n "lockfileVersion": 1 }').join(), /cannot be parsed/);
  assert.match(lockProblems("bun.lock", '{ "lockfileVersion": 9, "workspaces": {} }').join(), /lockfileVersion 9/);
  assert.match(lockProblems("bun.lock", '{ "lockfileVersion": 1, "workspaces": { "": { "dependencies": { "x": "1.0.0" } } } }').join(), /no `packages` map/);
  assert.equal(bunfigProblem("bunfig.toml", "# why\n[install]\nexact = true\nminimumReleaseAge = 604800\n"), undefined);
  assert.equal(bunfigProblem("bunfig.toml", "[install]\nexact = true\nminimumReleaseAge = 604800\n[test]\npreload = [\"./setup.ts\"]\n"), undefined);
  assert.equal(bunfigProblem("bunfig.toml", '[install]\nexact = true\nminimumReleaseAge = 604800\nminimumReleaseAgeExcludes = ["@aidenhq/sdk"]\n'), undefined);
  assert.match(bunfigProblem("bunfig.toml", '[install]\nexact = true\nminimumReleaseAge = 604800\nminimumReleaseAgeExcludes = ["left-pad"]\n') ?? "", /must be exactly/);
  assert.match(bunfigProblem("bunfig.toml", '[install]\nexact = true\nminimumReleaseAge = 604800\nminimumReleaseAgeExcludes = ["@aidenhq/sdk", "x"]\n') ?? "", /must be exactly/);
  assert.match(bunfigProblem("bunfig.toml", undefined) ?? "", /missing/);
  assert.match(bunfigProblem("bunfig.toml", "[install]\nexact = true\nminimumReleaseAge = 604800\n[install.scopes]\nx = \"https://evil.example/\"\n") ?? "", /only \[install\] and \[test\]/);
  assert.match(bunfigProblem("bunfig.toml", '[install]\nexact = true\nminimumReleaseAge = 604800\nregistry = "https://evil.example/"\n') ?? "", /\[install\] must be exactly/);
});

test("an npm repository's package-lock.json entries are checked the same way", async () => {
  const npmLock = (pkgs: Record<string, string>) => ({ packages: { "": { name: "app" }, ...Object.fromEntries(Object.entries(pkgs).map(([k, v]) => [`node_modules/${k}`, { version: v, integrity: sri(`${k}${v}`.replace(/[^A-Za-z0-9]/g, "")), resolved: `https://registry.npmjs.org/${k}/-/${k}-${v}.tgz` }])) } });
  const changes = npmChangedEntries(npmLock({ "tiny-dep": "1.0.0" }), npmLock({ "tiny-dep": "1.0.1", "old-dep": "2.0.0" }));
  assert.deepEqual(changes.map((c) => `${c.name}@${c.version}`), ["tiny-dep@1.0.1", "old-dep@2.0.0"]);
  assert.match((await check({ changes, getJson, now })).join(), /tiny-dep@1\.0\.1 .*3\.0 days/);
});

// The exception list says only what is still used: a security exception names a version some other tracked file carries, and an owner approval is no older than its expiry.
test("every supply-chain exception is still used and unexpired", () => {
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const others = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0")
    .filter((f) => f && !/(^|\/)supply-chain-(source-)?exceptions\.yaml$/.test(f))
    .map((f) => { try { return readFileSync(join(repo, f), "utf8"); } catch { return ""; } }); // ignore: a tracked path deleted from the working tree holds nothing
  // A pin is one line naming the package and the version, or a file that names the package and sets the version on a `NAME=1.2.3` line of its own.
  const used = (name: string, version: string, digest?: string) => {
    const bare = version.replace(/^.*?(?=v?\d+(\.\d+)*$)/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return others.some((t) => t.split("\n").some((l) => l.includes(name) && l.includes(version) && (!digest || l.includes(digest)))
      || (!digest && t.includes(name) && new RegExp(`^[A-Z][A-Z0-9_]*=v?${bare}$`, "m").test(t)));
  };
  const today = new Date().toISOString().slice(0, 10);
  const bad = readExceptions(readFileSync(join(repo, ".github/supply-chain-exceptions.yaml"), "utf8")).flatMap((e) =>
    e.package && e.version && !used(e.package, e.version, e.digest) ? [`${e.package}@${e.version} appears in no other tracked file: delete the exception`]
      : e.owner === "approved" && e.ecosystem === "npm" && (e.expires ?? "") < today ? [`${e.package}@${e.version} expired ${e.expires}: delete the exception`] : []);
  assert.deepEqual(bad, []);
});

test("the advisory report reads the packages of a bun.lock and the requirements of a go.mod", () => {
  assert.deepEqual(lockPackages(JSON.stringify(lock({ "tiny-dep": "1.0.0", w: ["w@workspace:packages/w"] }))), ["tiny-dep@1.0.0"]);
  assert.deepEqual(goRequires("module example.com/m\n\ngo 1.24\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgolang.org/x/net v0.4.0 // indirect\n)\nrequire example.org/c v2.0.0+incompatible\n"),
    [{ module: "github.com/a/b", version: "v1.2.3" }, { module: "golang.org/x/net", version: "v0.4.0" }, { module: "example.org/c", version: "v2.0.0+incompatible" }]);
});

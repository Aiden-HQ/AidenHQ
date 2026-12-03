// The library index (sources.ts): the product's default `library` marketplace, whose listings alone carry a tier and an author,
// and only at the canonical URL and path and at exactly the listed commit. The canonical URL is served from a throwaway local
// repository through git's insteadOf, so nothing reaches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { LIBRARY_URL } from "../compiler/sources.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const mods = join(repo, "scripts/test/fixtures/mods");
const git = (dir: string, ...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();

// The canonical index URL, answered by a local repository: library/marketplace.json listing the twin at ./twin.
const index = mkdtempSync(join(tmpdir(), "library-"));
mkdirSync(join(index, "library"));
cpSync(join(repo, "fixtures/twin"), join(index, "library/twin"), { recursive: true });
const commit = (plugins: unknown[]) => {
  writeFileSync(join(index, "library/marketplace.json"), JSON.stringify({ name: "library", plugins }));
  git(index, "add", ".");
  git(index, "commit", "-qm", "index");
  return git(index, "rev-parse", "HEAD");
};
git(index, "init", "-q");
const community = commit([{ name: "twin", source: "./twin", author: "acme" }]);
const verified = commit([{ name: "twin", source: "./twin", author: "acme", tier: "verified" }]);
// Still listed, but its source is no longer valid (a remote source with no sha).
const malformed = commit([{ name: "twin", source: { source: "github", repo: "acme/twin" }, author: "acme" }]);
// A refused source type for the pinned module, and an entry with no valid name beside it.
const refused = commit([{ name: "twin", source: { source: "npm", package: "twin" } }, { name: "Bad Name", source: "./twin" }]);
const empty = commit([]);
const gitconfig = join(index, ".gitconfig-test");
writeFileSync(gitconfig, `[url "${index}"]\n\tinsteadOf = ${LIBRARY_URL}\n`);
process.env.GIT_CONFIG_GLOBAL = gitconfig;

/** The fixture product with a default library pin at `sha`. */
function product(sha: string) {
  const dir = mkdtempSync(join(tmpdir(), "product-"));
  cpSync(mods, dir, { recursive: true });
  writeFileSync(join(dir, "modules/library.json"), JSON.stringify({ name: "library", url: LIBRARY_URL, path: "library", sha }));
  return dir;
}
function instance(modules: unknown[], extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core", ...modules], settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com" }, ...extra }));
  mkdirSync(join(dir, "agents"));
  return dir;
}
const fetch = () => ({ cacheDir: mkdtempSync(join(tmpdir(), "sources-")), parse: (t: string) => YAML.parse(t) });
const twinOf = (out: { catalog: Record<string, unknown>[] }) => out.catalog.find((x) => x.name === "twin")!;

test("a library listing at its listed commit is community or verified as the index says, with its author", () => {
  assert.deepEqual([twinOf(compile(product(community), instance(["twin@library"]), { fetch: fetch() })).tier, twinOf(compile(product(community), instance(["twin@library"]), { fetch: fetch() })).author], ["community", "acme"]);
  const browse = twinOf(compile(product(verified), instance([]), { fetch: fetch(), browse: true }));
  assert.deepEqual([browse.browse, browse.tier, browse.author, (browse.at as { sha: string }).sha], [true, "verified", "acme", verified]);
});

test("a per-module pin off the listed commit is unlisted; an instance's own library entry wins over the product's", () => {
  const pinned = compile(product(verified), instance([{ id: "twin@library", sha: community }]), { fetch: fetch() });
  assert.equal(twinOf(pinned).tier, "unlisted", "the index (at its pin) lists another commit");
  // The routines of anything not official start paused: the twin has none, so the rule is checked on the tier alone here.
  const own = [{ name: "library", source: { source: "git-subdir", url: LIBRARY_URL, path: "library" }, sha: verified }];
  assert.equal(twinOf(compile(product(community), instance(["twin@library"], { marketplaces: own }), { fetch: fetch() })).tier, "verified");
});

test("an empty index still lists the library marketplace (the kernel row's marketplaces)", () => {
  const out = compile(product(empty), instance([]), { fetch: fetch(), browse: true });
  const kernel = out.catalog.find((x: { name: string }) => x.name === "kernel");
  assert.deepEqual(kernel.marketplaces, [{ name: "library", url: LIBRARY_URL, path: "library", sha: empty, builtin: true }]);
  assert.ok(!out.catalog.some((x: { marketplace?: string }) => x.marketplace === "library"));
  assert.ok(readFileSync(join(index, "library/marketplace.json"), "utf8").includes("[]"));
});

test("an install pinned with its source keeps compiling at its own commit after an index bump or a removal", () => {
  const installed = [{ id: "twin@library", sha: community, source: { url: LIBRARY_URL, path: "library/twin" } }];
  for (const [index, why] of [[verified, "the index lists a newer commit"], [empty, "the index dropped it"], [malformed, "the index's listing is malformed now"], [refused, "the index refuses to parse"]] as const) {
    const twin = twinOf(compile(product(index), instance(installed), { fetch: fetch() }));
    assert.deepEqual([(twin.at as { sha: string }).sha, twin.tier, twin.author], [community, "unlisted", undefined], why);
  }
  // At the commit and source the index lists, it is the index's tier again.
  assert.equal(twinOf(compile(product(community), instance(installed), { fetch: fetch() })).tier, "community");
  // A pin with no saved source still reads its folder from the listing, so a removal fails loudly.
  assert.throws(() => compile(product(empty), instance([{ id: "twin@library", sha: community }]), { fetch: fetch() }), /lists no module twin/);
  assert.throws(() => compile(product(refused), instance(["twin@library"]), { fetch: fetch() }), /npm sources are refused/);
});

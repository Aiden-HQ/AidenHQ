import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleLibrary } from "../../src/lifecycle/index.ts";
import { pinnedRoots, savedGitHubToken } from "../../src/modhost/index.ts";
import { githubRepoOf } from "../../src/runtime/index.ts";
import type { Store } from "../../src/store/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";

test("the kernel's module library fetches with the GitHub credential helper", () => {
  const token = async () => "token-123";
  const remote = (repo: string) => `https://github.com/${repo}.git`;
  const library = moduleLibrary("/tmp/aidenhq-data", { token, remote });
  expect(library.root).toBe("/tmp/aidenhq-data/modules");
  expect(library.fetch.cacheDir).toBe("/tmp/aidenhq-data/modules-cache");
  expect(library.fetch.token).toBe(token);
  expect(library.remote).toBe(remote);
  expect(library.fetch.credentialHelper).toStartWith("!bun ");
  expect(existsSync(library.fetch.credentialHelper.slice("!bun ".length))).toBe(true);
});

test("the module fetch credential helper answers a github.com get with the minted token only", () => {
  const helper = moduleLibrary("/tmp/aidenhq-data").fetch.credentialHelper.slice("!bun ".length);
  const run = (mode: string, input: string, token: string) => execFileSync("bun", [helper, mode], { input, encoding: "utf8", env: { ...process.env, AIDENHQ_GIT_TOKEN: token } });
  const ask = "protocol=https\nhost=github.com\npath=acme/private.git\n";
  expect(run("get", ask, "ghs_x")).toBe("username=x-access-token\npassword=ghs_x\n");
  expect(run("get", ask.replace("github.com", "example.com"), "ghs_x")).toBe("");
  expect(run("get", ask, "")).toBe("");
  expect(run("store", ask, "ghs_x")).toBe("");
});

test("a saved GitHub sign-in is read from the vault before the module host starts", async () => {
  const ws = WorkspaceId.parse("00000000-0000-4000-8000-000000000001");
  const files = new Map<string, string>([[
    `connections/${ws}/github/octocat.json`,
    JSON.stringify({ access_token: "gho_saved", scope: "repo" }),
  ]]);
  const store = { pool: { query: async () => ({ rows: [{ account: "octocat" }] }) } } as unknown as Store;
  const vault = { get: (n: string) => files.get(n), put: () => undefined, remove: () => undefined, list: () => [...files.keys()] };
  expect(await savedGitHubToken({ store, ws, vault })).toBe("gho_saved");
  // A token due to be refreshed is not used unrefreshed: it reads as no credential, never an expired one.
  files.set(`connections/${ws}/github/octocat.json`, JSON.stringify({ access_token: "gho_saved", expires_at: Date.now() - 1 }));
  expect(await savedGitHubToken({ store, ws, vault })).toBeUndefined();
});

test("an owned GitHub URL is read with or without .git and a trailing slash", () => {
  for (const url of ["https://github.com/acme/private", "https://github.com/acme/private.git", "https://github.com/acme/private/"]) expect(githubRepoOf(url)).toBe("acme/private");
  expect(githubRepoOf("https://example.com/acme/private")).toBeUndefined();
  expect(githubRepoOf("https://github.com/acme")).toBeUndefined();
});

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const sh = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
function fakeRepo() {
  const dir = temp("ahq-repo-");
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@example.test");
  sh(dir, "config", "user.name", "T");
  return {
    dir,
    commit(files: Record<string, string>): string {
      for (const [p, text] of Object.entries(files)) {
        mkdirSync(join(dir, p, ".."), { recursive: true });
        writeFileSync(join(dir, p), text);
      }
      sh(dir, "add", "-A");
      sh(dir, "commit", "-q", "-m", "c");
      return sh(dir, "rev-parse", "HEAD");
    },
  };
}

test("a saved local pin is recovered on a cold start from the repository its pin names", async () => {
  const repo = fakeRepo();
  const sha = repo.commit({ "modules/kit/manifest.yaml": "protocol: 2\nname: kit\ntitle: kit\ndescription: A test module.\n", "agents/x.md": "rules\n" });
  const store = { pool: { query: async () => ({ rows: [{ name: "kit", tier: "local", enabled: true, source: { repo: "acme/instance", path: "modules/kit", sha, digest: "sha256:" + "0".repeat(64) } }] }) } } as unknown as Store;
  const ws = WorkspaceId.parse("00000000-0000-4000-8000-000000000002");
  const root = temp("ahq-root-");
  const fetch = { cacheDir: temp("ahq-cache-") };
  const asked: string[] = [];
  const pinned = await pinnedRoots(store, ws, { root, fetch, marketplaces: [], remote: (r) => (asked.push(r), repo.dir) });
  expect(asked).toEqual(["acme/instance"]);
  // The files fetch (the digest is ours, not the pinned one), so the rejection is the approved digest's, not a missing instance.
  expect(pinned.find((p) => p.name === "kit")).toMatchObject({ refused: expect.stringContaining("differ from the approved digest") });
  // Without a remote and without an instance it is refused as having nothing to fetch from.
  expect((await pinnedRoots(store, ws, { root: temp("ahq-root-"), fetch, marketplaces: [] })).find((p) => p.name === "kit")).toMatchObject({ refused: expect.stringContaining("no instance repository") });
});

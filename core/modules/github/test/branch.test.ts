import { expect, test } from "bun:test";
import { githubSource } from "../src/source.ts";
import { config, fakeGithub } from "./fake-github.ts";

// An auto-deploying app's branch is read on its own scope, whether or not its repository is watched: a move is a `push`.
test("an app's deploy branch is its own scope: the first read is a baseline, a move is one push, an unchanged branch says nothing", async () => {
  const gh = fakeGithub();
  const source = githubSource({ http: gh.http, now: () => Date.parse("2026-12-01T12:00:00Z"), config: config({ deployBranches: [{ repo: "acme/dash", branch: "release/v2" }, { repo: "bad repo", branch: "main" }, { repo: "acme/dash", branch: "bad name" }] }) });
  // Kept while the apps platform is loaded (a loaded module's name is a feature), whatever the bulk ingest toggle says.
  expect((await source.scopes("default")).map((s) => ({ scope: s.scope, requiredBy: s.requiredBy }))).toEqual([{ scope: "branch:acme/dash@release/v2", requiredBy: ["@feeds"] }]);
  // A lookup that fails leaves the other scopes listed.
  const failing = githubSource({ http: gh.http, now: () => Date.parse("2026-12-01T12:00:00Z"), config: { ...config({ repos: ["acme/api"] }), deployBranches: async () => Promise.reject(new Error("apps down")) } });
  const preserved: { scope: string; requiredBy?: string[] }[] = [];
  expect((await failing.scopes("default", (scope, requiredBy) => preserved.push({ scope, ...(requiredBy ? { requiredBy: [...requiredBy] } : {}) }))).map((s) => s.scope)).toEqual(["feed:acme/api"]);
  expect(preserved).toEqual([{ scope: "branch:", requiredBy: ["@feeds"] }]);
  const scope = "branch:acme/dash@release/v2";
  gh.set("/repos/acme/dash/branches/release%2Fv2", { commit: { sha: "a".repeat(40) } });
  let state: Record<string, unknown> = {};
  const pass = async () => {
    const r = await source.fetch(scope, { token: "" }, "live", state);
    if (!("page" in r)) throw new Error(JSON.stringify(r));
    const set = r.page.state && "set" in r.page.state ? r.page.state.set : undefined;
    if (set) state = { ...state, ...set };
    return r.page.items.flatMap((i) => i.events ?? []);
  };
  expect(await pass()).toEqual([]);
  expect(await pass()).toEqual([]);
  gh.set("/repos/acme/dash/branches/release%2Fv2", { commit: { sha: "b".repeat(40) } });
  expect(await pass()).toEqual([{ resource: "acme/dash", id: "acme/dash@release/v2:push:1", kind: "push", data: { ref: "refs/heads/release/v2", before: "a".repeat(40), after: "b".repeat(40) } }]);
  expect(await pass()).toEqual([]);
  expect(gh.conditional.length).toBeGreaterThan(0);
  // Back and forth: each move is its own event.
  gh.set("/repos/acme/dash/branches/release%2Fv2", { commit: { sha: "a".repeat(40) } });
  expect((await pass()).map((e) => e.id)).toEqual(["acme/dash@release/v2:push:2"]);
  gh.set("/repos/acme/dash/branches/release%2Fv2", { commit: { sha: "b".repeat(40) } });
  expect((await pass()).map((e) => e.id)).toEqual(["acme/dash@release/v2:push:3"]);
});

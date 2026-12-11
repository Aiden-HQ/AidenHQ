import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { planNeed } from "../../src/modhost/index.ts";

// The GitHub module's App routes mint what each write needs: a direct merge may need contents and workflows (GitHub refuses an
// App short of workflows on a PR that changes .github/workflows/; the plan narrows it to contents otherwise), a branch update
// both contents and pull requests (docs/design/github-identity.md). The merge queue's enqueue is GraphQL, the owner's sign-in:
// no App route; nor is the async merge API a stacked PR's queue entry goes through (GitHub refuses an App there).
const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../modules/github/manifest.yaml"), "utf8")), "official");
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const github = Object.values(parsed.manifest.connections ?? {}).find((c) => c.app);
if (!github) throw new Error("the github manifest declares no App connection");
const need = (method: string, path: string, permissions?: string[]) => planNeed(github, [{ method, path: `https://api.github.com${path}`, ...(permissions ? { permissions } : {}) }])?.permissions;

test("each pull request write asks the App for the permissions GitHub requires of it", () => {
  expect(need("PUT", "/repos/acme/api/pulls/7/merge")).toEqual({ contents: "write", workflows: "write" });
  // A merge whose PR changes no workflow narrows the route to contents: an installation without workflows still sends it.
  expect(need("PUT", "/repos/acme/api/pulls/7/merge", ["contents"])).toEqual({ contents: "write" });
  // A name the route does not declare narrows nothing.
  expect(need("PUT", "/repos/acme/api/pulls/7/merge", ["statuses"])).toEqual({ contents: "write", workflows: "write" });
  // GitHub refuses an App on its async merge API: no route mints a token for it, so the owner's sign-in sends it.
  expect(need("PUT", "/repos/acme/api/pulls/7/merge-async")).toBeUndefined();
  expect(need("PUT", "/repos/acme/api/pulls/7/merge-async/abc")).toEqual({ pull_requests: "write" });
  expect(need("PUT", "/repos/acme/api/pulls/7/update-branch")).toEqual({ contents: "write", pull_requests: "write" });
  expect(need("PATCH", "/repos/acme/api/pulls/7")).toEqual({ pull_requests: "write" });
  expect(need("POST", "/repos/acme/api/pulls")).toEqual({ pull_requests: "write", contents: "write" });
  // Reading the list asks only pull_requests: an App without contents still covers it.
  expect(need("GET", "/repos/acme/api/pulls")).toEqual({ pull_requests: "read" });
  expect(need("HEAD", "/repos/acme/api/pulls")).toEqual({ pull_requests: "read" });
});

test("a comment or label write asks pull_requests too: GitHub refuses an issues-only token on a pull request", () => {
  expect(need("POST", "/repos/acme/api/issues/7/comments")).toEqual({ issues: "write", pull_requests: "write" });
  expect(need("PATCH", "/repos/acme/api/issues/comments/99")).toEqual({ issues: "write", pull_requests: "write" });
  expect(need("GET", "/repos/acme/api/issues/7/comments")).toEqual({ issues: "read" });
  expect(need("POST", "/repos/acme/api/issues/7/labels")).toEqual({ issues: "write", pull_requests: "write" });
  expect(need("PUT", "/repos/acme/api/issues/7/labels")).toEqual({ issues: "write", pull_requests: "write" });
  expect(need("DELETE", "/repos/acme/api/issues/7/labels/legacy")).toEqual({ issues: "write", pull_requests: "write" });
  // The label and update plans narrow an ordinary issue to `issues`, so an issues-only App still sends it.
  expect(need("POST", "/repos/acme/api/issues/7/labels", ["issues"])).toEqual({ issues: "write" });
  expect(need("DELETE", "/repos/acme/api/issues/7/labels/legacy", ["issues"])).toEqual({ issues: "write" });
  // Reading labels is not a PR-only write: the generic issues route still covers it.
  expect(need("GET", "/repos/acme/api/issues/7/labels")).toEqual({ issues: "read" });
});

test("pr_merge's verifier reaches the async merge API only for a stack ask, at the head, with the queue action and nothing else", () => {
  const merge = github.sends.pr_merge?.verify;
  if (!merge?.allowed || !merge.only?.body) throw new Error("pr_merge declares no verifier");
  expect(merge.routes).toContainEqual({ route: "PUT /repos/[^/]+/[^/]+/pulls/\\d+/merge-async", when: { arg: "stack", in: ["merge_queue"] } });
  // Both fields are required on that route, and the action is the stack argument itself, which is `merge_queue` or absent.
  expect(merge.member).toContainEqual({ arg: "head", at: "/sha", required: true, route: "PUT /repos/[^/]+/[^/]+/pulls/\\d+/merge-async" });
  expect(merge.member).toContainEqual({ arg: "stack", at: "/merge_action", required: true, route: "PUT /repos/[^/]+/[^/]+/pulls/\\d+/merge-async" });
  expect(merge.allowed["/merge_action"]).toEqual(["merge_queue"]);
  expect(merge.allowed["/sha"]).toEqual(["[0-9a-f]{40}"]);
  // The only body fields a pr_merge request may carry: no bypass of the queue's rules can be named.
  expect(merge.only.body).toEqual(["sha", "merge_method", "commit_message", "merge_action", "query", "variables"]);
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { generateKeyPairSync } from "node:crypto";
import type { AppMint } from "../../src/modhost/index.ts";
import { githubCodeHost } from "../../src/sandbox/index.ts";
import type { Seen } from "../fakes/http-vendor.ts";
import { githubWorld, type GithubWorld } from "../github-world.ts";

// The GitHub module's App routes mint what each write needs: a direct merge may need contents and workflows (GitHub refuses an
// App short of workflows on a PR that changes .github/workflows/; the plan narrows it to contents otherwise), a branch update
// both contents and pull requests (docs/design/github-identity.md). The merge queue's enqueue is GraphQL, the owner's sign-in:
// no App route; nor is the async merge API a stacked PR's queue entry goes through (GitHub refuses an App there).
const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../modules/github/manifest.yaml"), "utf8")), "official");
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const github = Object.values(parsed.manifest.connections ?? {}).find((c) => c.app);
if (!github) throw new Error("the github manifest declares no App connection");
// The real mint (core/src/sandbox/codehost.ts) against a fake GitHub that accepts what `installed` lists.
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const app = (installed: Record<string, string>) => (api: string): AppMint =>
  githubCodeHost((n) => ({ "github-app/app_id": "12345", "github-app/key.pem": KEY })[n], { api, fetchImpl: fetch }).app;
const path = (r: Seen) => r.path.split("?")[0] ?? "";
function answers(w: GithubWorld, installed: Record<string, string>) {
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/installation") return { status: 200, body: { id: 7, permissions: installed } };
    if (p === "/app") return { status: 200, body: { id: 12345, slug: "aidenhq" } };
    if (p === "/app/installations/7/access_tokens") return { status: 201, body: { token: "app-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
    if (r.method !== "GET") return { status: 201, body: { id: 1 } };
    if (p === "/user") return { status: 200, body: { login: "owner" } };
    return { status: 200, body: { number: 7, html_url: "https://github.com/acme/api/issues/7", title: "t", state: "open", labels: [], created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" } };
  };
}

test("a comment write asks pull_requests too: GitHub refuses an issues-only token on a pull request, so an installation without it files as the owner", async () => {
  for (const [installed, as] of [[{ issues: "write", metadata: "read" }, "Bearer token-gh"], [{ issues: "write", pull_requests: "write", metadata: "read" }, "Bearer app-token"]] as const) {
    const w = await githubWorld({ dynamicMints: true });
    try {
      w.useApp(app({ ...installed }));
      answers(w, { ...installed });
      await w.h.q("update core.tools set review = 'none' where tool = 'github_issue_comment'");
      expect(await w.call("github_issue_comment", { url: "acme/api#7", body: "Looks fixed." })).toMatchObject({ kind: "ok" });
      expect(w.vendor.seen.filter((r) => r.method === "POST" && path(r) === "/repos/acme/api/issues/7/comments").map((r) => r.headers.authorization)).toEqual([as]);
      const asked = w.vendor.seen.filter((r) => path(r) === "/app/installations/7/access_tokens").map((r) => JSON.parse(r.body.toString()).permissions);
      expect(asked).toEqual(as === "Bearer app-token" ? [{ issues: "write", pull_requests: "write" }] : []);
    } finally {
      await w.close();
    }
  }
}, 120_000);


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

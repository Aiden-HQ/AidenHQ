// The owner's backfill checkpoint: a PR whose facts the kernel never took must be walked again after a restart, never recorded done.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFlow } from "../service/src/flow.ts";

const listen = (s: Server) => new Promise<string>((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as any).port}`)));

test("a backfill whose facts the kernel refused is not checkpointed as done", async () => {
  let refuse = true;
  const posts: any[] = [];
  const kernel = createServer((q, r) => {
    let body = "";
    q.on("data", (c) => (body += c)).on("end", () => {
      if (q.url === "/v1/facts") {
        posts.push(JSON.parse(body || "{}"));
        return refuse ? r.writeHead(401, { "content-type": "application/json" }).end('{"error":{"type":"unauthorized"}}') : r.writeHead(200, { "content-type": "application/json" }).end("{}");
      }
      r.writeHead(404).end("{}");
    });
  });
  const url = await listen(kernel);
  const cacheDir = mkdtempSync(join(tmpdir(), "flow-backfill-"));
  const REPO = "acme-agents/widget";
  const pr = { number: 7, head: { sha: "a".repeat(40), ref: "feature" }, created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", title: "t", body: "b", user: { login: "x" }, state: "open" };
  const gh = async (_m: string, path: string) => {
    const clean = path.split("?")[0]!;
    if (clean === `/repos/${REPO}/issues`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/issues/events`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/pulls`) return { status: 200, body: [pr], headers: new Headers() };
    if (clean === `/repos/${REPO}/issues/${pr.number}/timeline`) return { status: 200, body: [], headers: new Headers() };
    if (clean === `/repos/${REPO}/commits/${pr.head.sha}/check-runs`) return { status: 200, body: { check_runs: [] }, headers: new Headers() };
    return { status: 200, body: [], headers: new Headers() };
  };
  const flow = createFlow({ kernelUrl: url, key: "k", cacheDir, log: () => {}, repos: async () => [REPO], gh, ours: async () => false, self: async () => "owner1", bot: async () => undefined });
  // The facts cannot be taken: the backfill fails, and the checkpoint must not say the PR was walked.
  await flow.backfill();
  const saved = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(saved.status.state, "failed");
  assert.equal(saved.done?.[REPO], undefined, "a PR whose facts were refused is not recorded as walked");
  assert.ok(posts.length > 0, "the facts were attempted");
  // Once the kernel takes them, the same PR is walked and the whole repo is recorded finished.
  refuse = false;
  await flow.backfill();
  const after = JSON.parse(readFileSync(join(cacheDir, "backfill.json"), "utf8"));
  assert.equal(after.status.state, "done");
  kernel.close();
  kernel.closeAllConnections();
});

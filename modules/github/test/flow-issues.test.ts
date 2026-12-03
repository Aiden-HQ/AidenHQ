// flow.ts's `observe` from the feed's events: an issue's close becomes `issue.closed` (the fact a wait naming an issue ends at);
// a pull request's close is already `pr.closed`/`pr.merged`, so the same event fires no `issue.closed` for it.
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFlow } from "../service/src/flow.ts";

const listen = (s: Server) => new Promise<string>((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as any).port}`)));

function rig() {
  const posts: { facts: { type: string; subject: string; data?: Record<string, unknown> }[] }[] = [];
  const kernel = createServer((q, r) => {
    let body = "";
    q.on("data", (c) => (body += c)).on("end", () => {
      if (q.url === "/v1/facts") { posts.push(JSON.parse(body || "{}")); return r.writeHead(200, { "content-type": "application/json" }).end("{}"); }
      r.writeHead(404).end("{}");
    });
  });
  const cacheDir = mkdtempSync(join(tmpdir(), "flow-issues-"));
  const mk = async () => {
    const url = await listen(kernel);
    const flow = createFlow({ kernelUrl: url, key: "k", cacheDir, log: () => {}, repos: async () => ["acme/app"], gh: async () => ({ status: 200, body: [], headers: new Headers() }), ours: async () => false, self: async () => "owner1", bot: async () => undefined });
    return { flow, observe: flow.observe({ runs: () => [], rollup: () => ({ contexts: { nodes: [] } }) }) };
  };
  return { mk, posts, close: () => { kernel.close(); kernel.closeAllConnections(); } };
}

test("an issue's close is an issue.closed fact with its state_reason; a pull request's close is not", async () => {
  const r = rig();
  const { flow, observe } = await r.mk();
  const fields = { repo: "acme/app", number: 2533, state_reason: "completed" };
  await observe({ id: "ev:1", kind: "issues.closed", resource: "acme/app", data: { number: 2533, state_reason: "completed", closed_at: "2026-12-03T10:59:38Z" } }, {});
  // GitHub emits issues.closed for a PR too: the feed already turned that into pr.closed/pr.merged, so it records nothing here.
  await observe({ id: "ev:2", kind: "issues.closed", resource: "acme/app", data: { number: 12, state_reason: "completed", closed_at: "2026-12-03T10:59:38Z" } }, { pr: { merged_at: "2026-12-03T10:00:00Z" } });
  await flow.flush();
  const facts = r.posts.flatMap((b) => b.facts).filter((f) => f.type === "issue.closed");
  assert.deepEqual(facts.map((f) => [f.subject, f.data]), [["issue:acme/app#2533", { ...fields, merged: false }]]);
  r.close();
});

test("a pull request closed, reopened and closed again records both closes: the fact is versioned by the close's time, not the head", async () => {
  const r = rig();
  const { flow, observe } = await r.mk();
  const pr = { head: { sha: "f".repeat(40) }, state: "closed", closed_at: "2026-12-03T10:00:00Z" };
  await observe({ id: "ev:10", kind: "pull_request.closed", resource: "acme/app", data: { number: 12, closed_at: "2026-12-03T10:00:00Z" } }, { pr });
  // The same head closes a second time (reopened, no new commit): a new close, so the first must not swallow it.
  await observe({ id: "ev:11", kind: "pull_request.closed", resource: "acme/app", data: { number: 12, closed_at: "2026-12-03T11:00:00Z" } }, { pr: { ...pr, closed_at: "2026-12-03T11:00:00Z" } });
  await flow.flush();
  const facts = r.posts.flatMap((b) => b.facts).filter((f) => f.type === "pr.closed" && f.subject === "pr:acme/app#12");
  assert.deepEqual(facts.map((f) => new Date(f.at).toISOString()), ["2026-12-03T10:00:00.000Z", "2026-12-03T11:00:00.000Z"]);
  r.close();
});

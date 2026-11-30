// The `read` op's PR answer: the fields its callers depend on (sessions' state/merge commit/feed watch) and the owner-task
// recheck's (the PR's reviews, and `self`, the owner's login the reviews are matched against). Additive: a field added here must
// not drop one the old answer carried.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answerOp, type OpsContext } from "../service/src/ops.ts";

test("the PR read answers the owner's login beside the PR and its reviews", async () => {
  let query = "";
  const pr = {
    number: 7, url: "https://github.com/acme/app/pull/7", state: "OPEN", isDraft: false, createdAt: "2026-11-01T00:00:00Z", closedAt: null, mergedAt: null, mergeCommit: null,
    reviews: { nodes: [{ author: { login: "owner1" }, state: "APPROVED", submittedAt: "2026-11-02T00:00:00Z" }] },
  };
  const ctx = {
    access: {
      identity: async () => ({ login: "owner1", name: "Owner", email: "o@example.com" }),
      rest: async (_m: string, p: string, body: any) => {
        if (p === "/graphql") { query = body.query; return { status: 200, body: { data: { repository: { isFork: false, isArchived: false, pullRequest: pr } } } }; }
        throw new Error(`unexpected ${p}`);
      },
    },
    feedWatched: () => true,
  } as unknown as OpsContext;
  const a = await answerOp("read", { repo: "acme/app", kind: "pr", number: 7 }, ctx);
  const j = a.json as any;
  assert.equal(j.repository.self, "owner1");
  assert.equal(j.repository.feedWatched, true);
  assert.equal(j.repository.pullRequest.state, "OPEN");
  assert.deepEqual(j.repository.pullRequest.reviews.nodes[0], { author: { login: "owner1" }, state: "APPROVED", submittedAt: "2026-11-02T00:00:00Z" });
  assert.match(query, /reviews\(last: 50\) \{ nodes \{ author \{ login \} state submittedAt body \} \}/, "a review body lets the Steward skip our own review posts (posted as the owner without the App)");
  assert.match(query, /createdAt closedAt mergedAt/, "a closed PR's own close time lets the Steward ignore a close before the ask");
});

test("an unreadable owner login leaves `self` out rather than failing the read", async () => {
  const ctx = {
    access: {
      identity: async () => { throw new Error("signed out"); },
      rest: async () => ({ status: 200, body: { data: { repository: { isFork: false, isArchived: false, pullRequest: { number: 1, state: "CLOSED", mergedAt: null, reviews: { nodes: [] } } } } } }),
    },
    feedWatched: () => false,
  } as unknown as OpsContext;
  const a = await answerOp("read", { repo: "acme/app", kind: "pr", number: 1 }, ctx);
  const j = a.json as any;
  assert.equal("self" in j.repository, false);
  assert.equal(j.repository.pullRequest.state, "CLOSED");
});

import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { HostFns, Refused } from "@aidenhq/core-sdk";
import { REOPEN_MUTATION } from "../src/client.ts";
import { carriesFingerprint, filedReport, EVIDENCE as evidenceSchema, normaliseFingerprint, productReads, productWrites, proveProductIssue, releaseProductSuccessor } from "../src/product.ts";
import type { Ctx } from "../src/tool.ts";

// The product-issue report's own rules, without a host: the fingerprint as it is filed and the text the reviewer sees
// (fingerprint normalised, this instance's names and hosts rewritten out, the privacy check run on the scrubbed result).

const issue = productWrites.github_product_issue!;
const status = productReads.github_product_issue_status!;

function statusCtx(deadline: number) {
  const settings = { github_product_repo: { value: "upstream-org/product" }, github_owner_terms: { value: [] } };
  const ctx = {
    call: { id: "c1", signal: new AbortController().signal, deadline: () => deadline },
    host: async (fn: string) => (fn === "settings.read" ? settings : fn === "writes.pending" || fn === "writes.unknown" ? false : fn === "writes.found" ? null : {}),
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
  };
  return ctx as never;
}

function ctxOf(o: { repo?: string; terms?: string[]; name?: string; email?: string; ref?: boolean; effect?: string } = {}): Ctx {
  const settings: Record<string, { value: unknown }> = {
    github_product_repo: { value: o.repo ?? "upstream-org/product" },
    github_owner_terms: { value: o.terms ?? [] },
    ...(o.name ? { owner_name: { value: o.name } } : {}),
    ...(o.email ? { owner_email: { value: o.email } } : {}),
  };
  const ctx = {
    call: { id: "c1", effectKey: o.effect ?? "effect-1", signal: new AbortController().signal, deadline: () => Date.now() + 10_000, ...(o.ref === false ? {} : { ref: { ws: "ws-1", agent: "agent-1" } }) },
    db: { query: async () => ({ rows: [{ salt: "a".repeat(64) }], rowCount: 1 }), tx: async (f: (q: unknown) => unknown) => f({ query: async () => ({ rows: [] }) }) },
    host: async (fn: string) => (fn === "settings.read" ? settings : fn === "writes.pending" || fn === "writes.unknown" ? false : fn === "writes.found" ? null : {}),
  };
  const gh = { get: async (path: string) => (path === "/search/issues" ? { total_count: 0, items: [] } : {}) };
  return { gh: gh as never, ctx: ctx as never };
}

const EVIDENCE = { module: "kernel", version: "abc1234", reproduction: "1. run it", log: "boom" };

test("the version field names both accepted forms and sends context to evidence.reproduction or the body", () => {
  const version = String(evidenceSchema.shape.version.description);
  expect(version).toContain("7-40 lowercase hex");
  expect(version).toContain("v1.2.3");
  expect(version).toContain("evidence.reproduction");
  expect(version).toContain("report body");
});

test("the fingerprint is lowercased and hyphenated before it is filed, and a hyphenated slug is left as it is", () => {
  expect(normaliseFingerprint("product-bug:Runner Rebase Asks")).toBe("product-bug:runner-rebase-asks");
  expect(normaliseFingerprint("product-bug:runner_rebase_asks")).toBe("product-bug:runner-rebase-asks");
  expect(normaliseFingerprint("product-bug:Runner_Rebase")).toBe("product-bug:runner-rebase");
  expect(normaliseFingerprint("  Product Bug: runner  rebase  asks! ")).toBe("product-bug:runner-rebase-asks");
  // Already a lowercase hyphen slug: the same string, so it dedupes to the issue that form opened.
  expect(normaliseFingerprint("product-bug:runner--rebase-asks")).toBe("product-bug:runner--rebase-asks");
  expect(normaliseFingerprint("product-bug:--runner-rebase-asks--")).toBe("product-bug:runner-rebase-asks");
  // Nothing to file under is refused, never filed as an empty or unanchored slug.
  for (const bad of ["product-bug:", "product-bug:!!", "product-bug:ab"]) expect(() => normaliseFingerprint(bad)).toThrow(/product-bug:<slug>/);
});

test("a fingerprint the old schema accepted keeps its exact form, trailing hyphen included", () => {
  // `product-bug:runner-rebase-` was valid before this change: trimming its final hyphen would make status miss the issue it
  // opened and a follow-up open a duplicate.
  expect(normaliseFingerprint("product-bug:runner-rebase-")).toBe("product-bug:runner-rebase-");
  expect(normaliseFingerprint("product-bug:telegram-typing-indicator")).toBe("product-bug:telegram-typing-indicator");
  // A form the old schema did not accept still normalises (its ends are trimmed), and the fleet's own spelling still files.
  expect(normaliseFingerprint("product-bug:Runner Rebase")).toBe("product-bug:runner-rebase");
  expect(normaliseFingerprint("product-bug:--runner-rebase--")).toBe("product-bug:runner-rebase");
});

test("long fingerprints that normalise close together stay distinct", () => {
  const long = (tail: string) => `product-bug:${"x".repeat(100)}${tail}`;
  const a = normaliseFingerprint(long("a"));
  const b = normaliseFingerprint(long("b"));
  expect(a).not.toBe(b);
  expect(a).toMatch(/^product-bug:[a-z0-9][a-z0-9-]{2,79}$/);
  expect(normaliseFingerprint("product-bug:telegram-typing")).not.toBe(normaliseFingerprint("product-bug:telegram-typing-indicator"));
});

test("a deterministic fingerprint scan cap is refused, not treated as a transient fault", async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, html_url: `https://github.com/upstream-org/product/issues/${i + 1}`, state: "open", body: "no marker" }));
  const gh = { get: async () => ({ total_count: 250, items }) } as never;
  const err = await issue
    .plan({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE }, { gh, ctx: ctxOf().ctx })
    .then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(Refused);
  expect(err instanceof Error ? err.message : "").toContain("matched more than 200 issues");
});

test("the args hook files the normalised fingerprint and scrubs this instance's names and hosts out of the report", async () => {
  const args = await issue.args!(
    { fingerprint: "product-bug:Runner Rebase Asks", title: "Boot loop on Alpha", body: "Seen on acme-internal.example after update.", evidence: { ...EVIDENCE, reproduction: "1. repro on acme-internal.example", log: "GET https://acme-internal.example/health failed" } },
    ctxOf({ terms: ["acme-internal.example"], name: "Alpha" }),
    false,
  );
  expect(args.fingerprint).toBe("product-bug:runner-rebase-asks");
  expect(args.title).toBe("Boot loop on [redacted]");
  const body = String(args.body);
  expect(body).toContain("[redacted] after update.");
  expect(body).toContain("1. repro on [redacted]");
  expect(body).toContain("GET https://[redacted]/health failed");
  expect(`${String(args.title)}\n${body}`).not.toMatch(/acme-internal|Alpha/);
  expect(body.endsWith("product-bug:runner-rebase-asks")).toBe(true);
});

test("a module whose slug is this instance's own name gets a schema-valid stand-in, not a prose marker", async () => {
  const args = (await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: { ...EVIDENCE, module: "dispatch" } }, ctxOf({ terms: ["dispatch"] }), false)) as { evidence: { module: string } };
  expect(args.evidence.module).toMatch(/^[a-z][a-z0-9-]{0,63}$/);
  expect(args.evidence.module).not.toBe("dispatch");
  // A module that is not an owner term is left as it is.
  const kept = (await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: { ...EVIDENCE, module: "kernel" } }, ctxOf({ terms: ["dispatch"] }), false)) as { evidence: { module: string } };
  expect(kept.evidence.module).toBe("kernel");
});

test("a rewrite that grows a field keeps it within its posting limit, so plan() does not refuse the approved call", async () => {
  // A log right at the 8,000 limit grows when `Ada` (one owner term) becomes `[redacted]`: the args hook cuts it back.
  const log = `${"x".repeat(7_990)} Ada`;
  const args = (await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: { ...EVIDENCE, log } }, ctxOf({ terms: ["Ada"] }), false)) as { evidence: { log: string } };
  expect(args.evidence.log.length).toBeLessThanOrEqual(8_000);
  expect(args.evidence.log).not.toMatch(/Ada/);
  // And plan() re-parses it without refusing: a near-limit log with an owner term still opens the issue.
  const gh = { get: async () => ({ items: [] }) } as never;
  const plan = await issue.plan(args, { gh, ctx: ctxOf({ terms: ["Ada"] }).ctx });
  const [req] = (plan as { requests: { body: { body: string } }[] }).requests;
  expect(String(req?.body.body)).toContain("It restarts.");
});

test("the posted report (signed after the hook) still carries its normalised fingerprint as the tool's marker", async () => {
  const args = await issue.args!({ fingerprint: "product-bug:Runner Rebase Asks", title: "Boot loop", body: "Seen on acme-internal.example.", evidence: EVIDENCE }, ctxOf({ terms: ["acme-internal.example"] }), false);
  // The kernel signs the body after the hook, so the signature closes it and the fingerprint sits just before it.
  const posted = `${String(args.body)}\n\nSent by assistant from [AidenHQ](https://aidenhq.ai)`;
  expect(carriesFingerprint(posted, "product-bug:runner-rebase-asks")).toBe(true);
  expect(carriesFingerprint(posted, "product-bug:runner-rebase")).toBe(false);
  // The hidden report mark shares the origin paragraph without moving the origin line GitHub sees.
  const instance = `instance=${createHmac("sha256", "a".repeat(64)).update("aidenhq-instance:ws-1").digest("hex").slice(0, 12)}`;
  expect(filedReport(posted, instance)).toBe(true);
});

test("the returned arguments carry no raw evidence, so the reviewer never sees a value the scrub rewrote", async () => {
  // What the reviewer reads is the returned arguments: the original evidence (a token, a private host) must not survive there.
  const args = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: `key ${"gh" + "p_" + "x".repeat(36)} on acme-internal.example`, evidence: { ...EVIDENCE, log: "GET https://acme-internal.example/health" } }, ctxOf({ terms: ["acme-internal.example"] }), false);
  expect(String(args.body)).toContain("key [redacted] on [redacted]");
  expect(JSON.stringify(args)).not.toMatch(/acme-internal|ghp_/);
});

test("the report carries a per-write mark, so two identical reports differ and a replay keeps its mark", async () => {
  const input = { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE };
  const one = await issue.args!(input, ctxOf({ effect: "write-1" }), false);
  const same = await issue.args!(input, ctxOf({ effect: "write-1" }), false);
  const two = await issue.args!(input, ctxOf({ effect: "write-2" }), false);
  expect(String(same.body)).toBe(String(one.body));
  expect(String(two.body)).not.toBe(String(one.body));
  expect(String(one.body)).toMatch(/<!-- Report-Mark: [0-9a-f]{32} -->/);
  expect(carriesFingerprint(one.body, "product-bug:boot-loop")).toBe(true);
});

test("the plan opens the issue with the scrubbed title and body and the normalised fingerprint as its marker", async () => {
  const args = await issue.args!(
    { fingerprint: "product-bug:Runner_Rebase asks", title: "Boot loop on Alpha", body: "Seen on acme-internal.example.", evidence: EVIDENCE },
    ctxOf({ terms: ["acme-internal.example"], name: "Alpha" }),
    false,
  );
  // Nothing is filed yet, so the dedupe search finds none and the plan opens an issue.
  const gh = { get: async () => ({ items: [] }) } as never;
  const plan = await issue.plan(args, { gh, ctx: ctxOf({ terms: ["acme-internal.example"], name: "Alpha" }).ctx });
  const [req] = (plan as { requests: { method: string; path: string; body: { title: string; body: string } }[] }).requests;
  expect(req?.method).toBe("POST");
  expect(req?.path).toBe("/repos/upstream-org/product/issues");
  expect(req?.body.title).toBe("Boot loop on [redacted]");
  expect(req?.body.body.startsWith("Seen on [redacted].\n\n**Module:** kernel@abc1234")).toBe(true);
  expect(req?.body.body).toContain("\n\nproduct-bug:runner-rebase-asks");
});

test("a stored reopen plan resumes only when its body can be sent by the actor now", async () => {
  const body = "Report.\n\n<!-- Report-Mark: 0123456789abcdef0123456789abcdef -->\nOrigin: instance=aaaaaaaaaaaa agent=bbbbbbbbbbbb\n\nproduct-bug:boot-loop\n\nSent by assistant from [AidenHQ](https://aidenhq.ai)";
  const args = { fingerprint: "product-bug:boot-loop", body };
  const issue = { number: 41, node_id: "I_41", html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, closed_at: "2026-12-15T12:00:00Z", body: "Earlier.\n\nproduct-bug:boot-loop" };
  const gh = (canSet: boolean, canReopen: boolean) => ({
    raw: async (path: string) => {
      if (path === "/repos/upstream-org/product/issues/41") return { status: 200, headers: {}, body: JSON.stringify(issue) };
      throw new Error(`unexpected read ${path}`);
    },
    get: async (path: string) => {
      if (path === "/repos/upstream-org/product/issues/41/comments") return [{ body, created_at: "2026-12-16T19:00:00Z" }];
      throw new Error(`unexpected read ${path}`);
    },
    graphql: async () => ({ repository: { issue: { viewerCanSetStatus: canSet, viewerCanReopen: canReopen } } }),
  });
  const c = (canSet: boolean, canReopen = true) => ({ gh: gh(canSet, canReopen) as never, ctx: ctxOf({ terms: [] }).ctx });
  const plan = (reopen: { method: string; path: string; body: unknown }) => ({
    requests: [{ method: "POST", path: "/repos/upstream-org/product/issues/41/comments", body: { body } }, reopen],
    report: { deduplicated: true, number: 41, state: "open", reopened: true, url: issue.html_url },
  });
  const patch = (body: unknown) => ({ method: "PATCH", path: "/repos/upstream-org/product/issues/41", body });
  const graphql = { method: "POST", path: "/graphql", body: { query: REOPEN_MUTATION, variables: { issueId: "I_41" } } };
  // An actor who can choose a status resumes only a status-only Backlog plan: the old combined body, a state-only PATCH
  // and a GraphQL reopen would all send the wrong shape.
  expect(await proveProductIssue(args, plan(patch({ status: "Backlog" })), c(true))).toEqual({ state: "resume", from: 1 });
  expect(await proveProductIssue(args, plan(patch({ state: "open", state_reason: "reopened" })), c(true))).toBeUndefined();
  expect(await proveProductIssue(args, plan(patch({ state: "open", state_reason: "reopened", status: "Backlog" })), c(true))).toBeUndefined();
  expect(await proveProductIssue(args, plan(graphql), c(true))).toBeUndefined();
  // An actor who cannot choose a status resumes only the GraphQL reopen: a stored state-only PATCH for a Done issue would
  // replay GitHub's 422.
  expect(await proveProductIssue(args, plan(graphql), c(false))).toEqual({ state: "resume", from: 1 });
  expect(await proveProductIssue(args, plan(patch({ state: "open", state_reason: "reopened" })), c(false))).toBeUndefined();
  expect(await proveProductIssue(args, plan(patch({ status: "Backlog" })), c(false))).toBeUndefined();
  // An actor who can neither choose a status nor reopen resumes nothing.
  for (const stored of [patch({ state: "open", state_reason: "reopened" }), patch({ status: "Backlog" }), graphql]) expect(await proveProductIssue(args, plan(stored), c(false, false))).toBeUndefined();
});

test("the answer says where the report went: a new issue, or an existing one it commented on (deduplicated, with its state), or comments_on", async () => {
  const args = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE }, ctxOf({ terms: [] }), false);
  const { ctx } = ctxOf({ terms: [] });
  const planned = async (gh: unknown, a: Record<string, unknown> = args) => (await issue.plan(a, { gh: gh as never, ctx })) as { requests: { method: string; path: string; body?: unknown }[]; report: unknown };
  // No issue carries the fingerprint: a new one is opened, and the answer says it is not a duplicate.
  const fresh = await planned({ get: async () => ({ items: [] }) });
  expect(fresh.requests[0]?.path).toBe("/repos/upstream-org/product/issues");
  expect(fresh.report).toEqual({ deduplicated: false });
  // A closed one carries it: the report is a comment on it, and the answer names that issue and its state.
  const closed = { number: 41, html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", body: "product-bug:boot-loop" };
  const hit = await planned({ get: async () => ({ items: [closed] }) });
  expect(hit.requests[0]?.path).toBe("/repos/upstream-org/product/issues/41/comments");
  expect(hit.report).toEqual({ deduplicated: true, number: 41, state: "closed", url: closed.html_url });
  // A completed closure is reopened after the comment, so the report reaches the work again.
  const completedIssue = { ...closed, node_id: "I_41", state_reason: "completed", status: { name: "Done", category: "completed" } };
  const reopened = (canSet: boolean, canReopen: boolean) => ({
    get: async () => ({ items: [completedIssue] }),
    raw: async () => ({ status: 200, headers: {}, body: JSON.stringify(completedIssue) }),
    graphql: async (doc: string, vars: unknown) => {
      expect([doc, vars]).toEqual(["issue_status", { owner: "upstream-org", name: "product", number: 41 }]);
      return { repository: { issue: { viewerCanSetStatus: canSet, viewerCanReopen: canReopen } } };
    },
  });
  const completed = await planned(reopened(true, true));
  expect(completed.requests.map((r) => [r.method, r.path])).toEqual([
    ["POST", "/repos/upstream-org/product/issues/41/comments"],
    ["PATCH", "/repos/upstream-org/product/issues/41"],
  ]);
  expect(completed.requests[1]?.body).toEqual({ status: "Backlog" });
  expect(completed.report).toEqual({ deduplicated: true, number: 41, state: "open", reopened: true, url: closed.html_url });
  // An issue's author without triage reopens a Done issue with GitHub's GraphQL reopenIssue, which takes no status.
  const author = await planned(reopened(false, true));
  expect(author.requests.map((r) => [r.method, r.path])).toEqual([
    ["POST", "/repos/upstream-org/product/issues/41/comments"],
    ["POST", "/graphql"],
  ]);
  expect(author.requests[1]?.body).toEqual({ query: REOPEN_MUTATION, variables: { issueId: "I_41" } });
  expect(author.report).toEqual({ deduplicated: true, number: 41, state: "open", reopened: true, url: closed.html_url });
  // An account that cannot choose a status or reopen is not given a doomed reopen: the report opens one linked successor.
  const blockedGh = reopened(false, false);
  const blockedArgs = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE }, { gh: blockedGh as never, ctx }, false);
  const blocked = await planned(blockedGh, blockedArgs);
  expect(blocked.requests.map((r) => [r.method, r.path])).toEqual([["POST", "/repos/upstream-org/product/issues"]]);
  const successorBody = String((blocked.requests[0]?.body as { body?: unknown })?.body);
  expect(successorBody.startsWith("**Recurrence of closed upstream-org/product#41** <!-- aidenhq:recurrence -->\n\nIt restarts.")).toBe(true);
  expect(successorBody).toContain("**Module:** kernel@abc1234");
  expect(successorBody.endsWith("\n\nproduct-bug:boot-loop")).toBe(true);
  expect(blocked.report).toEqual({ deduplicated: true, state: "open", successor_of: 41 });
  // A report prepared before the target became unreopenable carries no link, so the plan refuses rather than open an unlinked successor.
  await expect(planned(blockedGh, args)).rejects.toThrow(/prepared without a successor link/);
  // A report prepared as a successor is refused if the target can now be reopened instead.
  await expect(planned(reopened(true, true), blockedArgs)).rejects.toThrow(/changed while this report was prepared/);
  // Right before sending, the successor rechecks the target and claims its one creation.
  await expect(issue.args!(blockedArgs, { gh: blockedGh as never, ctx }, true, blocked)).resolves.toEqual(blockedArgs);
  await expect(issue.args!(blockedArgs, { gh: reopened(true, true) as never, ctx }, true, blocked)).rejects.toThrow(/can now be reopened/);
  const nowOpen = { ...completedIssue, state: "open", state_reason: "reopened", status: { name: "Backlog", category: "backlog" } };
  await expect(issue.args!(blockedArgs, { gh: { get: async () => ({ items: [] }), raw: async () => ({ status: 200, headers: {}, body: JSON.stringify(nowOpen) }), graphql: async () => ({}) } as never, ctx }, true, blocked)).rejects.toThrow(/no longer closed as completed/);
  // A status-null issue (a repository without issue statuses) still reopens with the state-only PATCH, without GraphQL.
  const noStatus = { ...closed, node_id: "I_41", state_reason: "completed", status: null };
  const bare = await planned({ get: async () => ({ items: [noStatus] }), raw: async () => ({ status: 200, headers: {}, body: JSON.stringify(noStatus) }) });
  expect(bare.requests.map((r) => [r.method, r.path])).toEqual([
    ["POST", "/repos/upstream-org/product/issues/41/comments"],
    ["PATCH", "/repos/upstream-org/product/issues/41"],
  ]);
  expect(bare.requests[1]?.body).toEqual({ state: "open", state_reason: "reopened" });
  expect(bare.report).toEqual({ deduplicated: true, number: 41, state: "open", reopened: true, url: closed.html_url });
  // A deliberate not_planned or duplicate closure (or one with no reason) is left closed: the comment alone.
  for (const state_reason of ["not_planned", "duplicate", null]) {
    const left = await planned({ get: async () => ({ items: [{ ...closed, state_reason }] }) });
    expect(left.requests).toHaveLength(1);
    expect(left.requests[0]?.path).toBe("/repos/upstream-org/product/issues/41/comments");
    expect(left.report).toEqual({ deduplicated: true, number: 41, state: "closed", url: closed.html_url });
  }
  // comments_on: the named open issue gets it, whatever the fingerprint.
  const named = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE, comments_on: "#600" }, ctxOf({ terms: [] }), false);
  const on = await planned({ get: async () => ({ state: "open", html_url: "https://github.com/upstream-org/product/issues/600" }) }, named);
  expect(on.report).toEqual({ deduplicated: false, via: "comments_on", number: 600, state: "open", url: "https://github.com/upstream-org/product/issues/600" });
  expect(issue.description).toContain("(deduplicated: true, with its state)");
  expect(issue.description).toContain("successor_of");
});

test("a successor plan is proved only by an open issue carrying this write's signed report", async () => {
  const body = `**Recurrence of closed upstream-org/product#41** <!-- aidenhq:recurrence -->\n\nReport.\n\n<!-- Report-Mark: 0123456789abcdef0123456789abcdef -->\nOrigin: instance=aaaaaaaaaaaa agent=bbbbbbbbbbbb\n\nproduct-bug:boot-loop\n\nSent by assistant from [AidenHQ](https://aidenhq.ai)`;
  const args = { fingerprint: "product-bug:boot-loop", body };
  const plan = {
    requests: [{ method: "POST", path: "/repos/upstream-org/product/issues", body: { title: "Boot loop", body } }],
    report: { deduplicated: true, state: "open", successor_of: 41 },
  };
  const closedTarget = { number: 41, html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const successor = (state: string) => ({ number: 50, node_id: "I_50", html_url: "https://github.com/upstream-org/product/issues/50", state, state_reason: state === "closed" ? "completed" : null, status: { name: state === "open" ? "Backlog" : "Done", category: state === "open" ? "backlog" : "completed" }, body });
  const gh = (state: string) => ({
    get: async (path: string) => {
      if (path === "/search/issues") return { items: [closedTarget, successor(state)] };
      if (path === "/repos/upstream-org/product/issues/41/comments") return [];
      if (path === "/repos/upstream-org/product/issues/50/comments") return [];
      throw new Error(`unexpected read ${path}`);
    },
    raw: async (path: string) => {
      if (path === "/repos/upstream-org/product/issues/41") return { status: 200, headers: {}, body: JSON.stringify(closedTarget) };
      if (path === "/repos/upstream-org/product/issues/50") return { status: 200, headers: {}, body: JSON.stringify(successor(state)) };
      throw new Error(`unexpected read ${path}`);
    },
  });
  const c = (state: string) => ({ gh: gh(state) as never, ctx: ctxOf({ terms: [] }).ctx });
  expect(await proveProductIssue(args, plan, c("open"))).toEqual({ state: "delivered", result: { deduplicated: true, number: 50, url: "https://github.com/upstream-org/product/issues/50", state: "open", successor_of: 41 } });
  // A successor that is closed again does not prove the recurrence is recorded as an open issue.
  expect(await proveProductIssue(args, plan, c("closed"))).toBeUndefined();
});

test("a recorded successor dedupes before search catches up, and a competing predecessor waits", async () => {
  const closed = { number: 41, node_id: "I_41", html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const successor = (body: string) => ({ number: 50, node_id: "I_50", html_url: "https://github.com/upstream-org/product/issues/50", state: "open", state_reason: null, status: { name: "Backlog", category: "backlog" }, body });
  let successorBody = "";
  const gh = {
    get: async (path: string) => {
      if (path === "/search/issues") return { items: [closed] };
      if (path.endsWith("/comments")) return [];
      throw new Error(`unexpected get ${path}`);
    },
    raw: async (path: string) => {
      if (path === "/repos/upstream-org/product/issues/41") return { status: 200, headers: {}, body: JSON.stringify(closed) };
      if (path === "/repos/upstream-org/product/issues/50") return { status: 200, headers: {}, body: JSON.stringify(successor(successorBody)) };
      throw new Error(`unexpected raw ${path}`);
    },
    graphql: async () => ({ repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } }),
  };
  const withClaims = (claim: "none" | "inflight" | "stale" | "recorded" | "own", ownMark = "") => {
    const base = ctxOf({ terms: [] });
    const inner = base.ctx as unknown as { db: unknown; host: (fn: string) => Promise<unknown> };
    const baseHost = inner.host;
    inner.host = async (fn: string, a?: unknown) => (fn === "writes.pending" || fn === "writes.unknown" ? false : fn === "writes.found" ? null : baseHost(fn));
    inner.db = {
      tx: async (f: (q: unknown) => unknown) => f({ query: async () => ({ rows: [] }) }),
      query: async (sql: string) => {
        if (sql.startsWith("select issue from product_successors")) return { rows: claim === "recorded" ? [{ issue: 50 }] : [], rowCount: 1 };
        if (sql.startsWith("select issue, mark, claimed_at")) {
          if (claim === "own") return { rows: [{ issue: null, mark: ownMark, fresh: true }], rowCount: 1 };
          return { rows: claim === "inflight" || claim === "stale" ? [{ issue: null, mark: "Report-Mark: 0123456789abcdef0123456789abcdef", fresh: claim === "inflight" }] : [], rowCount: 1 };
        }
        if (sql.startsWith("insert into product_successors")) return { rows: claim === "none" ? [{ target: 41 }] : [], rowCount: claim === "none" ? 1 : 0 };
        if (sql.startsWith("update product_successors")) return { rows: claim === "stale" ? [{ target: 41 }] : [], rowCount: claim === "stale" ? 1 : 0 };
        return { rows: [{ salt: "a".repeat(64) }], rowCount: 1 };
      },
    };
    return { gh: gh as never, ctx: base.ctx };
  };
  const successorArgs = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE }, withClaims("none"), false);
  successorBody = String(successorArgs.body);
  const successorPlan = { requests: [{ method: "POST", path: "/repos/upstream-org/product/issues", body: { title: "Boot loop", body: successorBody } }], report: { deduplicated: true, state: "open", successor_of: 41 } };
  expect(successorBody.startsWith("**Recurrence of closed upstream-org/product#41** <!-- aidenhq:recurrence -->")).toBe(true);
  // An open successor already recorded for the fingerprint wins over the lagging search: the recurrence is a comment on it.
  const deduped = (await issue.plan(successorArgs, withClaims("recorded"))) as { requests: { method: string; path: string }[]; report: unknown };
  expect(deduped.requests.map((r) => [r.method, r.path])).toEqual([["POST", "/repos/upstream-org/product/issues/50/comments"]]);
  expect(deduped.report).toEqual({ deduplicated: true, number: 50, state: "open", url: "https://github.com/upstream-org/product/issues/50" });
  // Before sending, another call's claim still in flight (or one whose successor already landed) refuses rather than open a second.
  await expect(issue.args!(successorArgs, withClaims("inflight"), true, successorPlan)).rejects.toThrow(/already being filed/);
  await expect(issue.args!(successorArgs, withClaims("recorded"), true, successorPlan)).rejects.toThrow(/already being filed/);
  // A claim whose lease expired is taken over, and the successor is opened. Each lookup names this write's own mark as its
  // schema-valid hash (never the whole "Report-Mark: ..." text).
  const stale = withClaims("stale");
  const staleCtx = stale.ctx as unknown as { host: (fn: string, a?: unknown) => Promise<unknown> };
  const lookups: { fn: string; args?: unknown }[] = [];
  const staleHost = staleCtx.host;
  staleCtx.host = async (fn, a) => (lookups.push({ fn, args: a }), staleHost(fn, a));
  await expect(issue.args!(successorArgs, stale, true, successorPlan)).resolves.toEqual(successorArgs);
  expect(lookups.map((l) => l.fn)).toEqual(["writes.pending", "writes.unknown", "writes.found"]);
  for (const l of lookups) {
    expect(l.args).toEqual({ tools: ["github_product_issue"], contains: "0123456789abcdef0123456789abcdef" });
    expect(HostFns["writes.pending"].args.safeParse(l.args).success).toBe(true);
  }
  // A repeated pre-send check of this same write owns its claim again.
  const ownMark = /Report-Mark: [0-9a-f]{32}/.exec(successorBody)?.[0] ?? "";
  await expect(issue.args!(successorArgs, withClaims("own", ownMark), true, successorPlan)).resolves.toEqual(successorArgs);
  // A stale claim is not taken over while its write is still sending, its delivery is unknown, or it is delivered unrecorded.
  for (const active of ["pending", "unknown", "found"] as const) {
    const held = withClaims("stale");
    const inner = held.ctx as unknown as { host: (fn: string) => Promise<unknown> };
    const prior = inner.host;
    inner.host = async (fn: string) =>
      fn === "writes.pending" ? active === "pending"
      : fn === "writes.unknown" ? active === "unknown"
      : fn === "writes.found" ? (active === "found" ? { task: "t", agent: "a", open: true } : null)
      : prior(fn);
    await expect(issue.args!(successorArgs, held, true, successorPlan)).rejects.toThrow(/already being filed/);
  }
  // The plan decides what is sent: a report prepared as a successor whose plan switched to commenting on the already-open
  // successor sends that comment, not a successor claim; a plan that still opens a successor is refused while one exists,
  // and a recheck without its stored plan refuses rather than claim or send blindly.
  await expect(issue.args!(successorArgs, withClaims("recorded"), true, deduped)).resolves.toEqual(successorArgs);
  await expect(issue.args!(successorArgs, withClaims("recorded"), true, successorPlan)).rejects.toThrow(/already being filed/);
  await expect(issue.args!(successorArgs, withClaims("stale"), true)).rejects.toThrow(/plan for this report is missing/);
  // The status read reports a recorded successor even when GitHub's search still returns only the closed predecessor.
  const openSuccessor = successor(successorBody);
  const statusGh = {
    get: async (path: string) => {
      if (path === "/search/issues") return { total_count: 1, items: [{ number: 41, html_url: closed.html_url, state: "closed", state_reason: "completed", body: closed.body }] };
      if (path.endsWith("/events")) return [];
      throw new Error(`unexpected get ${path}`);
    },
    raw: async (path: string) => {
      if (path === "/repos/upstream-org/product/issues/50") return { status: 200, headers: {}, body: JSON.stringify(openSuccessor) };
      throw new Error(`unexpected raw ${path}`);
    },
  };
  const statusBase = statusCtx(Date.now() + 5_000) as unknown as { db: { query: (sql: string) => Promise<{ rows: unknown[] }> } };
  statusBase.db = { query: async () => ({ rows: [{ issue: 50 }] }) };
  const statusResult = await status.run({ fingerprints: ["product-bug:boot-loop"] }, { gh: statusGh as never, ctx: statusBase as never });
  expect(statusResult).toEqual({
    issues: expect.arrayContaining([
      { fingerprint: "product-bug:boot-loop", number: 50, url: "https://github.com/upstream-org/product/issues/50", state: "open", state_reason: null },
      { fingerprint: "product-bug:boot-loop", number: 41, url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed" },
    ]),
  });
});

test("an inconclusive comment scan keeps a recorded successor claim instead of opening another", async () => {
  const closed = { number: 41, node_id: "I_41", html_url: "https://github.com/upstream-org/product/issues/41", state: "closed", state_reason: "completed", status: { name: "Done", category: "completed" }, body: "Earlier.\n\nproduct-bug:boot-loop" };
  const prepGh = {
    get: async (path: string) => (path === "/search/issues" ? { items: [closed] } : []),
    raw: async (path: string) => (path === "/repos/upstream-org/product/issues/41" ? { status: 200, headers: {}, body: JSON.stringify(closed) } : Promise.reject(new Error(`unexpected raw ${path}`))),
    graphql: async () => ({ repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } }),
  };
  const successorArgs = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: EVIDENCE }, { gh: prepGh as never, ctx: ctxOf({ terms: [] }).ctx }, false);
  const body = String(successorArgs.body);
  const successorPlan = { requests: [{ method: "POST", path: "/repos/upstream-org/product/issues", body: { title: "Boot loop", body } }], report: { deduplicated: true, state: "open", successor_of: 41 } };
  const gh = {
    get: async (path: string) => {
      // 20 pages of 100 comments, none carrying the fingerprint: the scan ends inconclusive, not "absent".
      if (path === "/repos/upstream-org/product/issues/50/comments") return Array.from({ length: 100 }, () => ({ body: "unrelated" }));
      throw new Error(`unexpected get ${path}`);
    },
    raw: async (path: string) => {
      if (path === "/repos/upstream-org/product/issues/41") return { status: 200, headers: {}, body: JSON.stringify(closed) };
      if (path === "/repos/upstream-org/product/issues/50") return { status: 200, headers: {}, body: JSON.stringify({ number: 50, node_id: "I_50", html_url: "https://github.com/upstream-org/product/issues/50", state: "open", state_reason: null, body: "Report without the marker" }) };
      throw new Error(`unexpected raw ${path}`);
    },
    graphql: async () => ({ repository: { issue: { viewerCanSetStatus: false, viewerCanReopen: false } } }),
  };
  let cleared = false;
  const base = ctxOf({ terms: [] });
  const inner = base.ctx as unknown as { db: { query: (sql: string) => Promise<{ rows: unknown[]; rowCount: number }> } };
  inner.db = {
    query: async (sql: string) => {
      if (sql.startsWith("select issue, mark, claimed_at")) return { rows: [{ issue: 50, mark: null, fresh: false }], rowCount: 1 };
      if (sql.startsWith("update product_successors")) {
        cleared = true;
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  await expect(issue.args!(successorArgs, { gh: gh as never, ctx: base.ctx }, true, successorPlan)).rejects.toThrow(/already being filed/);
  expect(cleared).toBe(false);
});

test("a refused create releases only the claim belonging to that write", async () => {
  const body = `**Recurrence of closed upstream-org/product#41** <!-- aidenhq:recurrence -->\n\nReport.\n\n<!-- Report-Mark: 0123456789abcdef0123456789abcdef -->\nOrigin: instance=aaaaaaaaaaaa agent=bbbbbbbbbbbb\n\nproduct-bug:boot-loop\n\nSent by assistant from [AidenHQ](https://aidenhq.ai)`;
  const queries: { sql: string; params?: unknown[] | undefined }[] = [];
  const ctx = { db: { query: async (sql: string, params?: unknown[]) => (queries.push({ sql, params }), { rows: [], rowCount: 1 }) } } as never;
  await releaseProductSuccessor(ctx, "upstream-org", "product", { fingerprint: "product-bug:boot-loop", body });
  expect(queries).toHaveLength(1);
  expect(queries[0]?.sql).toBe("delete from product_successors where repo = $1 and fingerprint = $2 and target = $3 and mark = $4 and issue is null");
  expect(queries[0]?.params).toEqual(["upstream-org/product", "product-bug:boot-loop", 41, "Report-Mark: 0123456789abcdef0123456789abcdef"]);
  // A normal new-issue request, a report for another fingerprint, or one naming another repository releases nothing.
  await releaseProductSuccessor(ctx, "upstream-org", "product", { fingerprint: "product-bug:boot-loop", body: "It restarts." });
  await releaseProductSuccessor(ctx, "upstream-org", "product", { fingerprint: "product-bug:another", body });
  await releaseProductSuccessor(ctx, "other-org", "other", { fingerprint: "product-bug:boot-loop", body });
  expect(queries).toHaveLength(1);
});

test("a private key in the report cannot swallow the origin and the fingerprint marker", async () => {
  // A key written so the rewrite misses it runs to the end of the text it is given; the report's own text is scrubbed
  // first, so the origin and the marker survive and a later report dedupes here.
  const key = "-----BEGIN RSA\u200bPRIVATE KEY-----\nMIIE";
  const body = `${key}\n\nSent by assistant`;
  await expect(issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body, evidence: EVIDENCE }, ctxOf(), false)).rejects.toThrow(/private key/);
});

test("the raw fingerprint is privacy-checked too, so an address it holds is not hidden by normalisation", async () => {
  await expect(issue.args!({ fingerprint: "product-bug:192.168.1.10-unreachable", title: "Boot loop", body: "The kernel restarts.", evidence: EVIDENCE }, ctxOf(), false)).rejects.toThrow(/IP address/);
});

test("the privacy check still refuses, after scrubbing, content the rewrite cannot reach", async () => {
  // A private key written with a zero-width space inside its header is not matched by the rewrite, so it still refuses.
  const key = "-----BEGIN RSA\u200bPRIVATE KEY-----\nMIIE\n-----END RSA\u200bPRIVATE KEY-----";
  await expect(issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: key, evidence: EVIDENCE }, ctxOf(), false)).rejects.toThrow(/private key/);
  // A plain credential is rewritten, not refused, and a name or host with it.
  const out = await issue.args!({ fingerprint: "product-bug:boot-loop", title: "Boot loop", body: `key ${"gh" + "p_" + "x".repeat(36)} on acme-internal.example`, evidence: EVIDENCE }, ctxOf({ terms: ["acme-internal.example"] }), false);
  expect(out.body).toContain("key [redacted] on [redacted]");
});

test("a known closed issue still answers when its events read never resolves", async () => {
  const fingerprint = "product-bug:boot-loop";
  const issues = [52, 53].map((number) => ({ number, html_url: `https://github.com/upstream-org/product/issues/${number}`, state: "closed", state_reason: "completed", body: `Earlier.\n\n${fingerprint}` }));
  const gh = {
    get: (path: string) => (path === "/search/issues" ? Promise.resolve({ total_count: issues.length, items: issues }) : new Promise(() => {})),
  };
  const deadline = Date.now() + 1000;
  const got = await status.run({ fingerprints: [fingerprint] }, { gh: gh as never, ctx: statusCtx(deadline) });
  expect(got).toEqual({
    issues: issues.map((i) => ({ fingerprint, number: i.number, url: i.html_url, state: "closed", state_reason: "completed" })),
  });
  expect(Date.now()).toBeLessThan(deadline);
});

test("fingerprints queued behind slow searches still get searched", async () => {
  const slow = [1, 2, 3, 4].map((n) => `product-bug:slow-${n}`);
  const queued = "product-bug:queued-one";
  const issue = { number: 60, html_url: "https://github.com/upstream-org/product/issues/60", state: "open", state_reason: null, body: `Earlier.\n\n${queued}` };
  const searched: string[] = [];
  const gh = {
    get: (path: string, query?: Record<string, string | number>) => {
      if (path !== "/search/issues") return Promise.resolve([]);
      const q = String(query?.["q"] ?? "");
      const asked = [...slow, queued].find((f) => q.includes(f)) ?? "";
      searched.push(asked);
      return asked === queued ? Promise.resolve({ total_count: 1, items: [issue] }) : new Promise(() => {});
    },
  };
  const deadline = Date.now() + 1000;
  const got = await status.run({ fingerprints: [...slow, queued] }, { gh: gh as never, ctx: statusCtx(deadline) });
  expect(got).toEqual({
    issues: [{ fingerprint: queued, number: 60, url: issue.html_url, state: "open", state_reason: null }],
    unresolved: slow.map((fingerprint) => ({ fingerprint, why: "GitHub did not answer before the lookup's deadline" })),
  });
  expect(searched).toContain(queued);
  expect(Date.now()).toBeLessThan(deadline);
});

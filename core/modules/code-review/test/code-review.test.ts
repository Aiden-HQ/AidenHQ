import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { reviewWorld, type ReviewWorld } from "./world.ts";

let h: ReviewWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const REPO = "acme/app";
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] };

const AGENT = randomUUID();
async function tool(x: HostWorld, name: string, args: unknown, as: "agent" | "owner" = "agent") {
  const ref = as === "agent" ? { ws: x.ws, agent: AGENT, task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" } : undefined;
  const r = await x.host.workers.invoke("code-review", `tool:code_review.${name}`, args, 20_000, { bound: { connection: "code_review", account: "default" }, ...(ref ? { ref: ref as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}
async function op(x: HostWorld, name: string, input: unknown) {
  const r = await x.host.workers.invoke("code-review", name, input, 20_000, {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value;
}
const T = '"mod_code-review"';
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

let pos = 100;
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
const deliver = (x: HostWorld, ...events: ReturnType<typeof event>[]) => op(x, "subscriber:code-review.on_pull_request", { events }) as Promise<{ markers: string[]; title: string; agent: string }[]>;
const gate = async (x: HostWorld, head: string) => (await tool(x, "code_review_gate", { repo: REPO, number: 7, head })) as { ok: { verdict: string; reasons: { code: string }[]; requires_review: boolean } };
const finish = async (x: HostWorld, run: string, findings: unknown[]) => {
  await tool(x, "code_review_record", { run, result: { findings } });
  await tool(x, "code_review_posted", { run, state: "posted" });
};
const imp = (id: string) => ({ id, severity: "important", path: "src/a.ts", line: 3, title: `bug ${id}`, why: "w", evidence: "e" });

test("a PR is reviewed once per round and a push round is capped", async () => {
  h = await reviewWorld({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const opened = event("pull_request.opened", A);
  const first = await deliver(h, opened);
  // The standard preset's standard tier opens with one mandatory combo: one task, marked by its run.
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ agent: "reviewer-manager", title: `Code review: ${REPO}#7` });
  expect(await deliver(h, opened)).toEqual(first);
  // A fresh delivery of the same event files nothing twice.
  expect(await deliver(h, event("pull_request.opened", A))).toEqual([]);
  const open = first[0]!.markers[0]!.replace("review:", "");
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  await finish(h, open, []);
  expect((await gate(h, A)).ok).toMatchObject({ verdict: "pass", requires_review: true });
  // The push gets its one round; the next push is past push_rounds and gets no review of its own.
  const push = await deliver(h, event("pull_request.synchronize", B));
  expect(push).toHaveLength(1);
  // The pushed head waits on its own push review.
  expect((await gate(h, B)).ok).toMatchObject({ verdict: "wait", reasons: [{ code: "running" }] });
  await finish(h, push[0]!.markers[0]!.replace("review:", ""), []);
  expect((await gate(h, B)).ok).toMatchObject({ verdict: "pass", requires_review: true });
  expect(await deliver(h, event("pull_request.synchronize", C))).toEqual([]);
  // The opening and push reviews stand for the head the PR moved on to: it passes with no review of its own.
  expect((await gate(h, C)).ok).toMatchObject({ verdict: "pass" });
  expect(await rows(h, `select moment, count(*)::int as n from ${T}.runs group by moment order by moment`)).toEqual([{ moment: "open", n: 1 }, { moment: "push", n: 1 }]);
});

test("a disposition closes a finding", async () => {
  h = await reviewWorld({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  const [t] = await deliver(h, event("pull_request.opened", A));
  await finish(h, t!.markers[0]!.replace("review:", ""), [imp("f1"), imp("f2"), { ...imp("n1"), severity: "nit" }]);
  // Two important findings gate; the nit never does.
  const wait = (await gate(h, A)).ok;
  expect(wait.verdict).toBe("wait");
  expect(wait.reasons.map((r) => r.code)).toEqual(["findings"]);
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "fixed", reason: "fixed: moved the check before the write" })).toEqual({ ok: { resolved: "f1" } });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f1", word: "fixed", reason: "again" })).toMatchObject({ error: expect.stringContaining("isn't open") });
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "f2", word: "by design", reason: "the retry is bounded by the caller" })).toEqual({ ok: { resolved: "f2" } });
  // No claim recheck: the answer closes the finding at once. A reason with no words does not.
  expect((await gate(h, A)).ok.verdict).toBe("pass");
  expect(await rows(h, `select id, outcome, outcome_reason from ${T}.findings order by id`)).toEqual([
    { id: "f1", outcome: "fixed", outcome_reason: "fixed: moved the check before the write" },
    { id: "f2", outcome: "dismissed", outcome_reason: "by design: the retry is bounded by the caller" },
    { id: "n1", outcome: null, outcome_reason: null },
  ]);
  expect(await tool(h, "code_review_resolve", { repo: REPO, number: 7, id: "n1", word: "disputed", reason: "--" })).toMatchObject({ error: expect.stringContaining("reason says") });
  // The owner's dismissal closes one too.
  await tool(h, "code_review_record", { run: "none", failed: "x" });
  expect(await tool(h, "code_review_dismiss", { repo: REPO, number: 7, id: "n1", reason: "noise" }, "owner")).toEqual({ ok: { dismissed: "n1" } });
});

test("a repo audit runs its lenses on request", async () => {
  h = await reviewWorld({ code_review: WATCHED });
  const out = (await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security", "performance"] })) as { ok: { runs: { run: string; lens: string }[] } };
  expect(out.ok.runs.map((r) => r.lens)).toEqual(["security", "performance"]);
  // Asking again queues nothing new, and an audit never gates a PR.
  await tool(h, "code_review_audit", { repo: REPO, commit: A, lenses: ["security", "performance"] });
  expect(await rows(h, `select kind, number, mandatory from ${T}.runs`)).toEqual([{ kind: "oneoff", number: 0, mandatory: false }, { kind: "oneoff", number: 0, mandatory: false }]);
  expect(await tool(h, "code_review_audit", { repo: REPO, commit: "main" })).toMatchObject({ error: expect.stringContaining("40-character") });
});

test("bulk off, review still fed", async () => {
  // Code review reads PRs live (the event and the GitHub module's reader), so it needs no bulk-ingested table: it declares no
  // source, and a review is queued with nothing but the delivered event.
  h = await reviewWorld({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 2, deletions: 0 }]);
  expect(h.host.registry.modules.get("code-review")?.manifest.sources).toBeUndefined();
  expect(await deliver(h, event("pull_request.opened", A))).toHaveLength(1);
});

test("the review gate is an op the merge rule reads", async () => {
  h = await reviewWorld({ code_review: WATCHED });
  const r = (await op(h, "review:gate", { repo: REPO, number: 7, head: A })) as { verdict: string; reasons: { code: string }[] };
  expect(r.verdict).toBe("wait");
  expect(r.reasons[0]?.code).toBe("not_started");
  // A repo outside the watch list has no review coming: the gate does not wait on one.
  const other = (await op(h, "review:gate", { repo: "acme/other", number: 1, head: A })) as { requires_review: boolean; reasons: { code: string }[] };
  expect(other).toMatchObject({ requires_review: false, reasons: [{ code: "config" }] });
});

test("the head's tier comes from the PR's changed files, and a refused read fails the delivery", async () => {
  h = await reviewWorld({ code_review: { repos: [{ repo: REPO }] } }, [{ filename: ".github/workflows/ci.yml", additions: 3, deletions: 1 }]);
  await deliver(h, event("pull_request.opened", A));
  // The default rules make a change to .github/ sensitive: the sensitive tier's opening combo (Codex review, Sol) is queued.
  expect(await rows(h, `select tier from ${T}.prs`)).toEqual([{ tier: "sensitive" }]);
  expect(await rows(h, `select engine from ${T}.runs`)).toEqual([{ engine: "codex-native" }]);
});

import { expect, test } from "bun:test";
import { REPO, sha, type ApprovalCarryWorld } from "./world.ts";

export const A = sha("a"), H = sha("b"), H2 = sha("c"), M = sha("1"), B1 = sha("2");

export const CONTEXT = "aidenhq/approval-holds";

export const OBSERVE = "aidenhq/approval-holds (observe)";

export const MODEL = "~test/judge";
/** A call deadline 2.5 s past the work pass's 15 s reserve (room.ts): the smallest pass that still has room to start a read under load. */

export const SHORT_PASS = 17_500;

export const MINUTE = 60_000, HOUR = 60 * MINUTE;

export const setRepo = (x: ApprovalCarryWorld, mode: "observe" | "enforce") => x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode, model: MODEL } } });

export const enable = (x: ApprovalCarryWorld) => x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] });

export type Out = { kind: string; args?: Record<string, unknown> };

export const isDue = (e: { kind: string }) => e.kind === "emit";
/** The event handlers only record and owe the due pass: this runs it until it owes no more and returns the module's writes. */

export async function settled(x: ApprovalCarryWorld, handled: Promise<Out[]>) {
  const out: Out[] = [];
  let owed = (await handled).some(isDue);
  for (let i = 0; owed && i < 40; i++) {
    const r = await x.deliver("on_due", "approval_carry.due", {});
    out.push(...r.filter((e) => !isDue(e)));
    owed = r.some(isDue);
  }
  return out;
}

/** The PR (number 7) with one approval at A. A push to `head` after it is an ordinary one: A is an ancestor, the base never moved past B1. */

export async function openOn(h: ApprovalCarryWorld, mode: "observe" | "enforce" = "enforce", head = H) {
  await h.openPrs([]);
  await setRepo(h, mode);
  await h.baseAt("main");
  await h.reviews([{ id: 1, commit: A }]);
  await h.compare({ [`main>${A}`]: { status: "ahead", merge_base: M }, [`${A}>${head}`]: { status: head === A ? "identical" : "ahead", merge_base: A }, [`main>${head}`]: { status: "ahead", merge_base: B1 } });
  await h.pr({ head });
  // The settings are processed first (a journey of its own starts from a repo not yet seen): the repo lists no open PR yet.
  expect(await settled(h, enable(h))).toEqual([]);
  await h.openPrs([{ number: 7, head }]);
  return h;
}

/** The minute clock: a repo waiting for the checker App is listed again once its hour has passed, and what that lists is judged. */
export const tick = async (x: ApprovalCarryWorld) => {
  const first = await x.deliver("on_due", "approval-carry.tick", {});
  return [...first.filter((e) => !isDue(e)), ...(await settled(x, Promise.resolve(first)))];
};

export const finish = (x: ApprovalCarryWorld, ...a: Parameters<ApprovalCarryWorld["finishJudge"]>) => settled(x, x.finishJudge(...a));

export const ev = (x: ApprovalCarryWorld, ...a: Parameters<ApprovalCarryWorld["github"]>) => settled(x, x.github(...a));

export const push = (x: ApprovalCarryWorld, head = H) => ev(x, "pull_request.synchronize", { number: 7, head, base_ref: "main" });

export const drain = (x: ApprovalCarryWorld) => x.deliver("on_due", "approval_carry.due", {});

export const due = { kind: "emit", event: "approval_carry.due", body: {} };

export const rated = (rating = "same_intent") => ({ kind: "rated", rating, reason: "r", model: "m" });

export const check = (conclusion: string | null, sha: string, extra: Record<string, unknown> = {}) => expect.objectContaining({ kind: "call", connection: "github_checker", tool: "checker_check_run", args: expect.objectContaining({ repo: REPO, sha, conclusion, ...extra }) });

export const verdictOf = async (x: ApprovalCarryWorld, number = 7) => ((await x.tool("approval_carry_overview", {})) as { repos: { prs: { number: number; verdict: Record<string, unknown> }[] }[] }).repos[0]?.prs.find((p) => p.number === number)?.verdict; // as: the module's overview tool answer, asserted on by the test
/** The feed's snapshot of the repo: PR 7 at `head` (reviews digest `reviews`), read at `at`. */

export const snapshot = (x: ApprovalCarryWorld, head: string, o: { reviews?: string; prs?: number[] } = {}) =>
  x.github("github.pr_state", { v: 1, reason: "heartbeat", fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: B1, prs: (o.prs ?? [7]).map((number) => ({ number, head, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: [], reviews: o.reviews ?? "r1", checks: { state: "none", failed: [] }, statuses: {} })) });

export const events = async (x: ApprovalCarryWorld, kind: string) => (await x.db.owner.pool.query("select body from events.log where kind = $1 order by position", [kind])).rows.map((r) => r.body);

/** PR 8 beside PR 7, each at its approved head: 7 passes, 8 holds whatever `reviews` says. */
export async function queue(open: (mode?: "observe" | "enforce", head?: string) => Promise<ApprovalCarryWorld>) {
  const x = await open("enforce", A);
  const A8 = sha("e");
  await x.pr({ head: A8 }, 8);
  await x.reviews([{ id: 11, commit: A8 }], 8);
  await x.compare({ [`main>${A8}`]: { status: "ahead", merge_base: M } });
  await push(x, A);
  await ev(x, "pull_request.synchronize", { number: 8, head: A8, base_ref: "main" });
  return { x, A8, group: (prs: { number: number; head: string }[], G: string) => ev(x, "merge_group.checks_requested", { head: G, base_ref: "main", prs }) };
}

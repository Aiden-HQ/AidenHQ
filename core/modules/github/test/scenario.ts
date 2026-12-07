import type { FakeGithub } from "./fake-github.ts";
import { pr } from "./fake-github.ts";

// Three reads of one repo, written once for the legacy feed (which produced the golden events) and the ported one.
export const REPO = "o/r";
export const T0 = Date.parse("2026-12-01T12:00:00Z");
export const at = (i: number) => T0 + i * 60_000;
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const H1 = "1".repeat(40);
const H1B = "9".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const TIP0 = "a".repeat(40);
const TIP1 = "e".repeat(40);

const ext = (id: number, o: Record<string, unknown>) => ({ id, user: { login: "ext" }, author_association: "NONE", ...o });

export const STEPS: ((gh: FakeGithub) => void)[] = [
  // The baseline: PR 1 is open; nothing is announced but the resync.
  (gh) => {
    gh.quietRepo(REPO, { pulls: [pr(1, { head: H1 })], branchSha: TIP0 });
    gh.head(REPO, H1, 1);
    gh.head(REPO, TIP0, 0);
  },
  // PR 2 (a draft) and 3 open; an issue, a label, a comment, a review comment, a status, a finished check run, a review and a push.
  (gh) => {
    gh.quietRepo(REPO, { pulls: [pr(1, { head: H1 }), pr(2, { head: H2, draft: true, created: stamp(at(0) + 30_000) }), pr(3, { head: H3, created: stamp(at(0) + 35_000) })], branchSha: TIP1 });
    gh.set(`/repos/${REPO}/issues?state=all&sort=created&direction=desc`, [
      ext(501, { number: 7, title: "Bug", body: "It breaks", state: "open", created_at: stamp(at(0) + 20_000), html_url: "https://github.com/o/r/issues/7", labels: [{ name: "bug" }] }),
      ext(502, { number: 2, title: "A PR", body: "", state: "open", pull_request: {}, created_at: stamp(at(0) + 30_000), html_url: "https://github.com/o/r/pull/2", labels: [] }),
    ]);
    gh.set(`/repos/${REPO}/issues/events`, [{ id: 801, event: "labeled", created_at: stamp(at(0) + 25_000), actor: { login: "ext" }, label: { name: "bug" }, issue: { number: 7, html_url: "https://github.com/o/r/issues/7" } }]);
    gh.set(`/repos/${REPO}/issues/comments?sort=created&direction=desc`, [ext(901, { body: "hello", created_at: stamp(at(0) + 40_000), issue_url: "https://api.github.com/repos/o/r/issues/7", html_url: "https://github.com/o/r/issues/7#issuecomment-901" })]);
    gh.set(`/repos/${REPO}/pulls/comments?sort=created&direction=desc`, [ext(951, { body: "nit", created_at: stamp(at(0) + 45_000), pull_request_url: "https://api.github.com/repos/o/r/pulls/1", html_url: "https://github.com/o/r/pull/1#r951", in_reply_to_id: 950 })]);
    gh.head(REPO, H1, 1, {
      runs: [{ id: 61, name: "build", check_suite: { id: 5 }, status: "completed", conclusion: "success", started_at: stamp(at(0) + 5_000), completed_at: stamp(at(0) + 15_000) }],
      statuses: [{ id: 71, context: "ci/legacy", state: "success", created_at: stamp(at(0) + 16_000) }],
      reviews: [{ id: 81, state: "APPROVED", commit_id: H1, submitted_at: stamp(at(0) + 50_000), user: { login: "lead" }, html_url: "https://github.com/o/r/pull/1#review-81" }],
    });
    // The outside author's access, which the ported feed reads where the legacy one asked its code host.
    gh.set(`/repos/${REPO}/collaborators/ext/permission`, { permission: "read" });
    gh.head(REPO, H2, 2);
    gh.head(REPO, H3, 3);
    gh.head(REPO, TIP1, 0);
    // The default branch's move from TIP0 to TIP1 brought one commit before its tip.
    gh.set(`/repos/${REPO}/compare/${TIP0}...${TIP1}`, { commits: [{ sha: "c".repeat(40) }, { sha: TIP1 }] });
  },
  // PR 1 moves to a new head and is retitled, PR 2 is ready, PR 3 was merged (it left the open list).
  (gh) => {
    gh.set(`/repos/${REPO}/pulls?state=open`, [pr(1, { head: H1B, title: "PR 1 renamed" }), pr(2, { head: H2, draft: false, created: stamp(at(0) + 30_000) })]);
    gh.set(`/repos/${REPO}/pulls/3`, { ...pr(3, { head: H3, created: stamp(at(0) + 35_000) }), state: "closed", merged_at: stamp(at(2) - 20_000), closed_at: stamp(at(2) - 20_000), merge_commit_sha: "f".repeat(40) });
    gh.head(REPO, H1B, 1);
  },
];

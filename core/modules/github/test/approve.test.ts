import { expect, test } from "bun:test";
import type { AppMint } from "../../../src/modhost/index.ts";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { sharedGithub, type GithubWorld } from "../../../test/github-world.ts";

// The App's approving review on the App-only connection: bound to the head, its id recorded, its earlier
// approvals on other heads dismissed, never sent as the owner. Synthetic data against a fake GitHub.

let g: GithubWorld | undefined;
// One world per configuration, reset between tests (a boot is a second): each test owns its tasks, repos and branches.
const pool = sharedGithub();

const HEAD = "a".repeat(40);
const OLD = "c".repeat(40);
const path = (r: Seen) => r.path.split("?")[0] ?? "";
const json = (r: Seen | undefined): Record<string, unknown> => JSON.parse(r?.body.toString("utf8") || "null") as Record<string, unknown>;
const sent = (w: GithubWorld) => w.vendor.seen.filter((r) => r.method !== "GET");
const CONN = "github_approve";
const REVIEW = (verdict: "pass" | "wait") => ({
  manifest: "provides: [review_gate]\nworker: { entry: src/main.ts }",
  main: `export default { ops: { review: () => (${verdict === "pass" ? `{ verdict: "pass", reasons: [] }` : `{ verdict: "wait", reasons: [{ code: "x", text: "findings" }] }`}) } };`,
});
const mint = (installed: boolean): ((api: string) => AppMint) => (api) => ({ api, token: async () => (installed ? { token: "app-token", app: "12345" } : undefined), forget() {} });
const pull = (o: { head?: string; state?: string; labels?: string[] } = {}) => ({ state: o.state ?? "open", labels: (o.labels ?? []).map((name) => ({ name })), head: { sha: o.head ?? HEAD, repo: { full_name: "acme/api" } } });
// Ship's own filing: a module call made as its agent (the world's agent stands in as Ship's), never an agent's run.
let filed = 0;
const approve = async (w: GithubWorld, args: Record<string, unknown>) => {
  await w.h.q("update core.agents set module = 'ship' where id = $1", [w.agent]);
  return w.h.core.writes.moduleWrite(w.h.ws, { module: "ship", agent: "assistant", authority: "external", key: `approve-${++filed}`, gated: true, connection: CONN, tool: "pr_approve", args: { repo: "acme/api", number: 7, head: HEAD, ask: "ship:1", ...args } });
};
// GitHub as the test plays it: the PR, and each review by id with its state.
const answers = (w: GithubWorld, o: { pr?: ReturnType<typeof pull>; reviews?: Record<string, { status?: number; state?: string }> } = {}) => {
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api/pulls/7") return { status: 200, body: o.pr ?? pull() };
    const one = /\/reviews\/(\d+)$/.exec(p)?.[1];
    if (r.method === "GET" && one) return o.reviews?.[one]?.status ? { status: o.reviews[one]!.status!, body: { message: "x" } } : { status: 200, body: { id: Number(one), state: o.reviews?.[one]?.state ?? "APPROVED" } };
    if (p === "/repos/acme/api/pulls/7/reviews") return { status: 200, body: { id: 99, state: "APPROVED" } };
    return { status: 200, body: {} };
  };
};
const rows = async (w: GithubWorld) => (await w.h.db.owner.pool.query("select review_id::text as id, head from mod_github.app_approvals order by review_id")).rows.map((r) => [r.id, r.head]);
const seed = (w: GithubWorld) => w.h.db.owner.pool.query("insert into mod_github.app_approvals (repo, number, review_id, head) values ('acme/api', 7, 55, $1), ('acme/api', 7, 56, $1)", [OLD]);

test("an approval is the App's review at the head, dismissing its own earlier ones on other heads, recorded once GitHub confirmed it", async () => {
  g = await pool("w9047a3", { publish: {}, app: mint(true), stubs: { "code-review": REVIEW("pass") } });
  const w = g;
  answers(w, { reviews: { "56": { state: "DISMISSED" } } });
  await seed(w);
  expect(await approve(w, {})).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => [r.method, path(r), json(r)])).toEqual([
    ["PUT", "/repos/acme/api/pulls/7/reviews/55/dismissals", { message: expect.stringContaining("another commit") }],
    ["POST", "/repos/acme/api/pulls/7/reviews", { event: "APPROVE", commit_id: HEAD }],
  ]);
  expect(sent(w).every((r) => r.headers.authorization === "Bearer app-token")).toBe(true);
  // The one GitHub no longer holds as an approval is forgotten, and the new review is the App's, at this head.
  expect(await rows(w)).toEqual([["99", HEAD]]);
  // A PR that moved on is never approved at the old head.
  expect(await approve(w, { head: "d".repeat(40) })).toMatchObject({ kind: "refused", why: expect.stringContaining("moved") });
  expect(sent(w)).toHaveLength(2);
}, 90_000);

test("an agent's run never files an approval, even holding the tool: only Ship's own filing does", async () => {
  g = await pool("w9047a3", { publish: {}, app: mint(true), stubs: { "code-review": REVIEW("pass") } });
  const w = g;
  answers(w);
  const result = await w.call("pr_approve", { repo: "acme/api", number: 7, head: HEAD, ask: "ship:1" }, CONN);
  expect(result).toMatchObject({ kind: "refused", why: expect.stringContaining("never an agent run's") });
  expect(sent(w)).toEqual([]);
}, 90_000);

test("a review lookup that failed keeps the record and stops the write, and where the App can't send it nothing goes as the owner", async () => {
  g = await pool("w9047a3", { publish: {}, app: mint(true), stubs: { "code-review": REVIEW("pass") } });
  const w = g;
  answers(w, { reviews: { "55": { status: 502 } } });
  await seed(w);
  expect((await approve(w, {})).kind).not.toBe("ok");
  expect(sent(w)).toHaveLength(0);
  expect(await rows(w)).toEqual([["55", OLD], ["56", OLD]]);
  // A deleted or inaccessible PR is refused, not retried as a transient hook failure.
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/pulls/7" ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: {} });
  expect(await approve(w, {})).toMatchObject({ kind: "refused", code: "hook_refused", why: expect.stringContaining("404") });
  expect(sent(w)).toHaveLength(0);
  // The App isn't installed on the repo: the write is refused (no sign-in is ever used), never filed as the owner.
  g = await pool("w9aa1d2", { publish: {}, app: mint(false), stubs: { "code-review": REVIEW("pass") } });
  const v = g;
  answers(v);
  expect(await approve(v, {})).toMatchObject({ kind: "refused" });
  expect(sent(v)).toHaveLength(0);
}, 90_000);

test("a PR the App opened is never approved by it, and GitHub's own answer for another bot's PR is left to GitHub", async () => {
  g = await pool("w9047a3", { publish: {}, app: mint(true), stubs: { "code-review": REVIEW("pass") } });
  const w = g;
  answers(w, { pr: { ...pull(), user: { type: "Bot" } } as never });
  // Opened through the module (its own record of the open): needs a person, nothing sent.
  await w.h.db.owner.pool.query("insert into mod_github.pr_tasks (repo, number, branch, task_id) values ('acme/api', 7, 'agent/x', gen_random_uuid())");
  expect(await approve(w, {})).toMatchObject({ kind: "refused", why: expect.stringContaining("needs a person (the GitHub App opened it)") });
  expect(sent(w)).toHaveLength(0);
  // A bot's PR the module didn't open (Dependabot's) is the App's to approve.
  await w.h.db.owner.pool.query("delete from mod_github.pr_tasks");
  expect(await approve(w, {})).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => [r.method, path(r)])).toEqual([["POST", "/repos/acme/api/pulls/7/reviews"]]);
}, 90_000);

test("an approval waits on code review's pass at that head and the hold label, and a stale App approval is dismissed alone on request", async () => {
  g = await pool("we86be9", { publish: {}, app: mint(true), stubs: { "code-review": REVIEW("wait") } });
  const w = g;
  answers(w);
  expect(await approve(w, {})).toMatchObject({ kind: "refused", why: expect.stringContaining("code review hasn't passed") });
  answers(w, { pr: pull({ labels: ["Ship:Stop"] }) });
  expect(await approve(w, {})).toMatchObject({ kind: "refused", why: expect.stringContaining("ship:stop") });
  expect(sent(w)).toHaveLength(0);
  // A caller's own stop label holds it too.
  answers(w, { pr: pull({ labels: ["halt"] }) });
  expect(await approve(w, { stop_label: "halt" })).toMatchObject({ kind: "refused", why: expect.stringContaining("`halt`") });
  expect(sent(w)).toHaveLength(0);
  // The dismissal alone needs neither: the earlier approval goes, nothing is approved.
  answers(w);
  await seed(w);
  expect(await approve(w, { dismiss_only: true })).toMatchObject({ kind: "ok" });
  expect(sent(w).map((r) => [r.method, path(r)])).toEqual([["PUT", "/repos/acme/api/pulls/7/reviews/55/dismissals"], ["PUT", "/repos/acme/api/pulls/7/reviews/56/dismissals"]]);
  // The dismissed records are gone, and the dismissal recorded no approval of its own.
  expect(await rows(w)).toEqual([]);
  expect(await approve(w, { dismiss_only: true })).toMatchObject({ kind: "refused", why: expect.stringContaining("no App approval") });
}, 90_000);

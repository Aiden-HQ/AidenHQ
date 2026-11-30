// An agent job box's git credential: any live agent job but a check job, a scoped recipe run, an untrusted agent or a task whose
// box fetched code from outside the repo gets a token, only for a repo the merge rules reach, and it is the App's installation
// token narrowed to that repo (never the owner's), asked of the code host through the kernel's own `app_token` op.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { createJobTools } from "../src/jobtools.ts";
import { createCodehost, covers } from "../src/codehost.ts";
import { mintToken } from "../src/gateway/token.ts";
import { serveOps, type OpsContext } from "../../modules/github/service/src/ops.ts";

const repos = { agentsOrgs: ["acme-agents"], product: "acme/widgets-product", listed: ["acme/maintained"] };
const setup = (autonomy = "full", isolation = () => undefined) => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, agent TEXT, task TEXT, state TEXT, authority TEXT)");
  db.exec("CREATE TABLE task_filers (task TEXT PRIMARY KEY, filer TEXT NOT NULL, source TEXT, untrusted INTEGER NOT NULL DEFAULT 0)");
  db.exec("CREATE TABLE job_untrusted (task TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  db.exec("INSERT INTO task_filers VALUES ('t5', 'module:ship', 'ship:acme/widgets-product/9:1', 1)");
  const ins = db.prepare("INSERT INTO jobs VALUES (?, 'ag1', ?, 'running', ?)");
  ins.run("j-session", "t1", JSON.stringify({ profile: "session", roles: ["kernel.session"] }));
  ins.run("j-crew", "t2", JSON.stringify({ profile: "crew", roles: [] }));
  ins.run("j-check", "t3", JSON.stringify({ profile: "check", roles: [] }));
  ins.run("j-scoped", "t4", JSON.stringify({ profile: "crew", roles: [], scope: "acme.recipe" }));
  ins.run("j-fork", "t5", JSON.stringify({ profile: "engineer", roles: [] }));
  const tools = createJobTools({ db, secret: () => "s", engines: () => [], reach: (r) => covers(r, ["@agents/*", "@product", "@listed"], repos), autonomy: () => autonomy, isolation });
  const tok = (job: string, task: string) => mintToken("s", { kind: "job", job, agentId: "ag1", issueId: task });
  return { tools, session: tok("j-session", "t1"), crew: tok("j-crew", "t2"), check: tok("j-check", "t3"), scoped: tok("j-scoped", "t4"), fork: tok("j-fork", "t5") };
};

test("a session gets a narrowed token", async () => {
  const { tools, session } = setup();
  const minted: unknown[] = [];
  const ctx = { app: { installed: async () => ({ id: 7, permissions: { contents: "write", pull_requests: "write", issues: "read", workflows: "write", metadata: "read" } }), mint: async (i: number, n: unknown) => (minted.push([i, n]), { token: "ghs_x", expires_at: "2026-11-25T01:00:00Z" }) } } as unknown as OpsContext;
  // The code host's executor, here: serveOps over a real http server, asked by the kernel's own appToken.
  const server = http.createServer((req, res) => void serveOps(req, res, ctx));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ch = createCodehost({
      repos: () => repos, grants: () => [], secret: () => "k",
      kind: () => ({ module: "github", floor: 0, tools: [], executor: { url: `${url}/aidenhq/v1/executor`, auth_secret: "k" } }) as never,
      resolver: { resolve: async (u: string) => ({ host: "127.0.0.1", port: Number(new URL(u).port), path: new URL(u).pathname }), forget: () => {} } as never,
    });
    const { repo } = tools.gitToken(session, { repo: "acme-agents/widgets" });
    assert.deepEqual(await ch.appToken(repo), { token: "ghs_x", expires_at: "2026-11-25T01:00:00Z" });
    assert.deepEqual(minted, [[7, { repositories: ["widgets"], permissions: { contents: "write", pull_requests: "write" } }]], "contents and pull requests only, never the App's wider grants (workflows)");
  } finally { server.close(); }
});

test("a crew job gets one; a check job and a scoped recipe run are refused", () => {
  const { tools, crew, check, scoped } = setup();
  assert.deepEqual(tools.gitToken(crew, { repo: "acme/widgets-product" }), { repo: "acme/widgets-product" });
  assert.throws(() => tools.gitToken(check, { repo: "acme-agents/widgets" }), { status: 403 });
  assert.throws(() => tools.gitToken(scoped, { repo: "acme-agents/widgets" }), { status: 403 });
});

test("a job on a task marked untrusted (a fork's PR) is refused", () => {
  const { tools, fork } = setup();
  assert.throws(() => tools.gitToken(fork, { repo: "acme/widgets-product" }), { status: 403, message: /runs a fork's code: GitHub reads go through the github tools/ });
});

test("an untrusted agent's job is refused, whatever its task", () => {
  // A third-party module with the default `untrusted` isolation: the compiler gives it no roles and no write tools, and a git
  // token is a write reach outside those grants (docs/design/sandboxing.md, module isolation).
  const { tools, crew } = setup("full", (agent) => (agent === "ag1" ? "untrusted" : undefined));
  assert.throws(() => tools.gitToken(crew, { repo: "acme/widgets-product" }), { status: 403, message: /untrusted: its jobs get no GitHub token/ });
});

test("a job whose box fetched a head from outside the repo is refused, and every later job on its task", () => {
  // Finding: `aidenhq ship checkout` of a contributor's fork head on an ordinary Engineer task. The code host names the head
  // outside the repo; the clone route marks the task, and this job and every later one on it gets no token.
  const { tools, crew } = setup();
  tools.untrust(crew);
  assert.throws(() => tools.gitToken(crew, { repo: "acme/widgets-product" }), { status: 403, message: /code from outside the repository/ });
  // A task with no mark still gets one (the mark is the task's, not the agent's).
  const other = setup();
  assert.deepEqual(other.tools.gitToken(other.crew, { repo: "acme/widgets-product" }), { repo: "acme/widgets-product" });
});

test("an outside repo is refused", () => {
  const { tools, session } = setup();
  assert.throws(() => tools.gitToken(session, { repo: "someone-else/widgets" }), { status: 403 });
});

test("autonomy off gives no token", () => {
  const { tools, session, crew } = setup("off");
  assert.throws(() => tools.gitToken(session, { repo: "acme-agents/widgets" }), { status: 403 });
  assert.throws(() => tools.gitToken(crew, { repo: "acme-agents/widgets" }), { status: 403 });
});

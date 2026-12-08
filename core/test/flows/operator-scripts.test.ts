// The operator's helper scripts (ops/operator/): run as the operator runs them, against a scripted owner MCP and OAuth server
// (no database): forms reads past Home's ten rows, approvals shapes the decision, a token that expired is refreshed once
// when several scripts run together, and verdict reads the review status of the PR's exact head.
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OPS = join(import.meta.dir, "..", "..", "..", "ops", "operator");
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

const run = (file: string, args: string[], env: Record<string, string>, input = "") =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const p = spawn(file, args, { env: { PATH: process.env.PATH ?? "", HOME: env.AIDENHQ_OPS_DIR ?? "", ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    p.stdin.end(input);
  });

const fence = (s: string) => `<untrusted-data source="text">${s}</untrusted-data>`;
const answer = (n: number) => ({ kind: "answer", id: `a${n}`, since: new Date().toISOString(), task: { id: `t${n}`, identifier: `T-${n}`, title: "x" }, question: { text: fence(`Question ${n}?`), untrusted: true }, questions: [{ question: fence(`Which ${n}?`), options: [fence("A"), fence("B")] }] });

// A core's owner MCP and OAuth token endpoint, scripted. `calls` records each tool call and each refresh.
function fakeCore(opts: { needs?: number; pending?: unknown[]; tokenDown?: boolean; html?: boolean; oldDays?: number; evil?: boolean } = {}) {
  const total = opts.needs ?? 0;
  const rows = Array.from({ length: total }, (_, i) => ({ ...answer(i + 1), ...(opts.evil ? { question: { text: fence("Which?\u001b[2J\u0007gone"), untrusted: true } } : {}), ...(opts.oldDays ? { since: new Date(Date.now() - opts.oldDays * 86_400_000).toISOString() } : {}) }));
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const refreshes: string[] = [];
  let valid = "access-1";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/token") {
        if (opts.tokenDown) return new Response("down", { status: 503 });
        const form = new URLSearchParams(await req.text());
        if (form.get("refresh_token") !== "refresh-1" && form.get("refresh_token") !== `refresh-${refreshes.length + 1}`) return Response.json({ error: "invalid_grant" }, { status: 400 });
        refreshes.push(form.get("refresh_token") ?? "");
        await Bun.sleep(150);
        valid = `access-${refreshes.length + 1}`;
        return Response.json({ access_token: valid, refresh_token: `refresh-${refreshes.length + 1}`, expires_in: 3600 });
      }
      if (url.pathname !== "/mcp") return new Response("no", { status: 404 });
      if (req.headers.get("authorization") !== `Bearer ${valid}`) return Response.json({ code: "signed_out" }, { status: 401 });
      const body: { id: number; params: { name: string; arguments: Record<string, unknown> } } = await req.json();
      const { name, arguments: args } = body.params;
      if (opts.html) return new Response("<html>sign in</html>", { status: 200 });
      calls.push({ tool: name, args });
      let data: Record<string, unknown> = {};
      if (name === "status") {
        const from = typeof args.needs_from === "number" ? args.needs_from : undefined;
        // Home lists the newest ten; a page reads on from an offset, 50 at a time.
        const slice = from === undefined ? rows.slice(0, 10) : rows.slice(from, from + 50);
        const next = (from ?? 10) + slice.length;
        data = from === undefined ? { needs: { total, rows: slice }, waiting: { total: 0 }, since: { items: [] } } : { needs: { total, rows: slice }, next_offset: next < total && slice.length ? next : null };
      }
      if (name === "approvals") data = { approvals: opts.pending ?? [], next_cursor: null };
      if (name === "fleet") data = { roster: [] };
      if (name === "ask") data = { chat: "T-9", replied: false, reply: null };
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }], structuredContent: data } });
    },
  });
  stops.push(() => void server.stop(true));
  const url = `http://127.0.0.1:${server.port}`;
  const dir = mkdtempSync(join(tmpdir(), "ops-"));
  const tokens = (over: Record<string, unknown> = {}) => writeFileSync(join(dir, "tokens.json"), JSON.stringify({ url, resource: `${url}/mcp`, token_endpoint: `${url}/token`, client_id: "c", access_token: "access-1", refresh_token: "refresh-1", expires_at: Date.now() + 3_600_000, ...over }), { mode: 0o600 });
  tokens();
  return { url, dir, calls, refreshes, tokens, env: { AIDENHQ_OPS_DIR: dir } as Record<string, string> };
}

test("forms reads every needs-you row past Home's newest ten", async () => {
  const c = fakeCore({ needs: 120 });
  const r = await run(`${OPS}/forms.sh`, [], c.env);
  expect(r.code).toBe(0);
  expect(r.out.split("\n").filter((l) => l.startsWith("== ")).length).toBe(120);
  expect(r.out).toContain("== T-120 (waiting_owner)");
  expect(r.out).toContain("Q: <untrusted-data source=\"text\">Which 7?</untrusted-data>  [<untrusted-data source=\"text\">A</untrusted-data> | <untrusted-data source=\"text\">B</untrusted-data>]");
  expect(c.calls.filter((x) => x.tool === "status").map((x) => x.args.needs_from)).toEqual([undefined, 10, 60, 110]);
});

test("approvals prints one JSON line per pending decision, with the ids decide takes", async () => {
  const pending = [{ id: "w1", connection: "slack", tool: "post", state: "pending", task: { id: "t1", identifier: "T-5", title: "x" }, agent: { key: "intake", name: "Intake" }, decision: { id: "d1", digest: "abcd1234abcd1234", state: "open", stale: false } }];
  const c = fakeCore({ pending });
  const r = await run(`${OPS}/approvals.sh`, [], c.env);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out.trim())).toEqual({ id: "w1", decision: "d1", digest: "abcd1234abcd1234", kind: "slack.post", state: "pending", identifier: "T-5", task: "t1", agent: "intake" });
});

test("an expired token is refreshed once for scripts that run together, and a dead refresh says to sign in again", async () => {
  const c = fakeCore({ needs: 1 });
  c.tokens({ expires_at: Date.now() - 1000 });
  const all = await Promise.all([run(`${OPS}/forms.sh`, [], c.env), run(`${OPS}/approvals.sh`, [], c.env), run(`${OPS}/forms.sh`, [], c.env)]);
  expect(all.map((r) => r.code)).toEqual([0, 0, 0]);
  expect(c.refreshes).toEqual(["refresh-1"]);
  const stored = JSON.parse(readFileSync(join(c.dir, "tokens.json"), "utf8"));
  expect([stored.refresh_token, statSync(join(c.dir, "tokens.json")).mode & 0o777]).toEqual(["refresh-2", 0o600]);
  c.tokens({ expires_at: 0, refresh_token: "gone" });
  const dead = await run(`${OPS}/approvals.sh`, [], c.env);
  expect(dead.code).not.toBe(0);
  expect(dead.err).toMatch(/login/);
});

test("a script with no sign-in says how to make one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-"));
  const r = await run(`${OPS}/forms.sh`, [], { AIDENHQ_OPS_DIR: dir });
  expect(r.code).not.toBe(0);
  expect(r.err).toMatch(/login/);
});

// verdict.sh against a `gh` that answers from a table: only the review status of the PR's own head counts. The fake runs the
// script's own `--jq` filter over the table with jq, as gh would.
const HEAD = "h".repeat(40);
async function verdict(statuses: { context: string; state: string; description: string }[]) {
  const dir = mkdtempSync(join(tmpdir(), "gh-"));
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$1" in
  pr) echo ${HEAD} ;;
  api) case "$2" in *"/commits/${HEAD}/statuses"*) shift 2; while [ "$1" != "--jq" ]; do shift; done; echo '${JSON.stringify(statuses)}' | jq -r "$2" ;; *) echo "wrong sha" >&2; exit 1 ;; esac ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return run(`${OPS}/verdict.sh`, ["7"], { PATH: `${dir}:${process.env.PATH ?? ""}` });
}

test("verdict passes only on a success status of the review context at the head", async () => {
  const pass = await verdict([{ context: "ci", state: "failure", description: "red" }, { context: "aidenhq/review", state: "success", description: "code review passed" }]);
  expect([pass.code, pass.out.split("\n")[0]]).toEqual([0, `#7 @ ${HEAD.slice(0, 8)}: 200 pass`]);
  const open = await verdict([{ context: "aidenhq/review", state: "failure", description: "2 important findings open" }]);
  expect([open.code, open.out.split("\n")[0]]).toEqual([1, `#7 @ ${HEAD.slice(0, 8)}: 200 fail`]);
  expect(open.out).toContain("2 important findings open");
  const wait = await verdict([{ context: "aidenhq/review", state: "pending", description: "code review is running" }]);
  expect([wait.code, wait.out.split("\n")[0]]).toEqual([1, `#7 @ ${HEAD.slice(0, 8)}: 200 wait`]);
  const none = await verdict([{ context: "ci", state: "success", description: "green" }]);
  expect([none.code, none.out.split("\n")[0]]).toEqual([1, `#7 @ ${HEAD.slice(0, 8)}: 200 wait`]);
});

test("a question older than four days is still listed; a number of days limits the list", async () => {
  const c = fakeCore({ needs: 2, oldDays: 6 });
  expect((await run(`${OPS}/forms.sh`, [], c.env)).out.split("\n").filter((l) => l.startsWith("== ")).length).toBe(2);
  expect((await run(`${OPS}/forms.sh`, ["4"], c.env)).out).toBe("");
});

test("a refused token request releases the refresh lock, so the next script is not held up", async () => {
  const c = fakeCore({ tokenDown: true });
  c.tokens({ expires_at: 0 });
  const first = await run(`${OPS}/approvals.sh`, [], c.env);
  expect(first.code).not.toBe(0);
  expect(first.err).toMatch(/could not be refreshed/);
  const started = Date.now();
  const second = await run(`${OPS}/approvals.sh`, [], c.env);
  expect(second.err).toMatch(/could not be refreshed/);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("a reply that is not a tool result is an error, never a success", async () => {
  const c = fakeCore({ html: true });
  const r = await run(`${OPS}/aiden-msg.sh`, ["T-5"], c.env, "hello");
  expect(r.code).not.toBe(0);
  expect(r.out).toBe("");
  expect(r.err).toMatch(/not a tool result/);
});

test("the owner's sign-in is never sent over plain http to another host", async () => {
  const c = fakeCore();
  c.tokens({ url: "http://core.example.com", resource: "http://core.example.com/mcp" });
  const r = await run(`${OPS}/approvals.sh`, [], c.env);
  expect(r.code).not.toBe(0);
  expect(r.err).toMatch(/needs https/);
  const login = await run("node", [join(OPS, "aidenhq-ops.mjs"), "login", "--url", "http://core.example.com", "--no-open"], c.env);
  expect(login.code).not.toBe(0);
  expect(login.err).toMatch(/needs https/);
});

test("terminal controls in an agent's words never reach the screen, and no name posts to the team's lead", async () => {
  const c = fakeCore({ needs: 1, evil: true });
  const f = await run(`${OPS}/forms.sh`, [], c.env);
  expect(f.code).toBe(0);
  expect(f.out).toContain("Which?");
  expect(f.out).not.toMatch(/[\u001b\u0007]/);
  const m = await run(`${OPS}/aiden-msg.sh`, [], c.env, "hi");
  expect([m.code, m.out.trim()]).toEqual([0, "200 T-9"]);
  expect(c.calls.filter((x) => x.tool === "ask").map((x) => x.args.agent)).toEqual([undefined]);
});

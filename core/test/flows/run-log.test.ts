import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, WorkspaceId } from "../../src/kinds/index.ts";
import { agentRuns, launcherClient } from "../../src/sandbox/index.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";

// `run_log`: a named run's session log through the launcher, masked and paged, only for a task in the caller's workspace.

// One world serves both tests; each starts from its boot state and an empty stub launcher.
const files = new Map<string, Uint8Array>();
const reads: string[] = [];
// A value the install's vault holds: run_log masks it however a page spells it.
const VAULT_SECRET = 'known-secret-"quoted"-9f2';
const fresh = sharedWorld(() => loopWorld({ launcherFiles: files, launcherReads: reads, secrets: () => [JSON.stringify({ api_key: VAULT_SECRET, short: "abc" })] }), async (l) => {
  await l.forget();
  files.clear();
  reads.length = 0;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));

type Seeded = { run: string; sandbox: string; task: string };

// A finished agent run: its task, work item, attempt and (unless `sandbox: false`) the session box it ran in.
async function seed(l: LoopWorld, agent: AgentId, o: { sandbox?: false; kind?: "check" } = {}): Promise<Seeded> {
  const run = `run-${randomUUID().slice(0, 8)}`;
  const number = 100 + Math.floor(Math.random() * 1_000_000);
  const [task] = await l.q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, $2, 'log target', $3, '{\"kind\":\"system\"}', 'owner') returning id::text as id", [l.ws, number, agent]);
  const item = `wi-${run}`;
  await l.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, 'o')", [l.ws, item, agent, task?.id]);
  await l.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence, state) values ($1, $2, $3, $4, 's', $5, 'owner', 1, 'done')", [l.ws, run, agent, task?.id, item]);
  const sandbox = `sbx-${run}`;
  if (o.sandbox === false) return { run, sandbox, task: String(task?.id) };
  if (o.kind === "check") {
    await l.q("insert into core.sandboxes (workspace_id, id, kind, launched_by, state, spec) values ($1, $2, 'check', $3, 'exited', '{}')", [l.ws, sandbox, run]);
  } else {
    await l.q("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec) values ($1, $2, 'session', $3, $4, $5, $6, 'exited', '{\"mode\":\"agent\"}')", [l.ws, sandbox, item, run, agent, task?.id]);
  }
  return { run, sandbox, task: String(task?.id) };
}

test("run_log returns both logs' first pages, masks a secret, and pages from the offset it names", async () => {
  const l = await fresh();
  const reader = await l.agent("reader");
  const target = await seed(l, reader);
  // The token starts just before the first page's end, so a page beginning inside it must still mask its head; a bearer value starts the harness.
  files.set(`${target.sandbox}/events.jsonl`, Buffer.from(`${"e".repeat(7_994)}\nghp_${"a".repeat(40)} after-token\n`));
  files.set(`${target.sandbox}/harness.log`, Buffer.from(`Authorization: Bearer ${"b".repeat(30)}\nahqs_${"s".repeat(40)}.${"m".repeat(43)}\n${"h".repeat(9_000)} HARNESS-END`));
  const progress = await seed(l, reader);
  // A JSON document inside a serialized string escapes its members, and a value can carry an escaped quote of its own.
  const escaped = String.raw`{"output":"{\"password\":\"ab\\\"zqx\"}"}`;
  const simple = String.raw`{"output":"{\"api_key\":\"hunter2\"}"}`;
  files.set(`${progress.sandbox}/progress.jsonl`, Buffer.from(`${escaped}\n${simple}\nprogress-event\n`));
  const plain = await seed(l, reader);
  files.set(`${plain.sandbox}/harness.log`, Buffer.from("p".repeat(20_000)));

  l.replyAs(
    reader,
    { events: calls(call("c1", "core__run_log", { run: target.run }), call("c2", "core__run_log", { run: target.run, file: "events", from: 7_500 }), call("c3", "core__run_log", { run: target.run, file: "events", from: 8_000 }), call("c4", "core__run_log", { run: target.run, file: "harness", from: 8_000 }), call("c5", "core__run_log", { run: target.run, file: "harness" }), call("c6", "core__run_log", { run: progress.run }), call("c7", "core__run_log", { run: plain.run, file: "harness" })) },
    { events: answer("Done.") },
  );
  const asker = await l.task(reader, { title: "read a log" });
  await l.settled(asker);
  const out = l.calls(reader).map((c) => c.text);

  // Both files, their sizes and their first pages; no raw secret or bearer value leaves the launcher.
  expect(out[0]).toContain(`Run ${target.run} (task #`);
  expect(out[0]).toContain("Events: events.jsonl");
  expect(out[0]).toContain("Harness: harness.log");
  expect(out[0]).toContain("[secret masked]");
  expect(out[0]).not.toContain("ghp_");
  expect(out[0]).not.toContain("b".repeat(30));
  expect(out[0]).not.toContain("ahqs_");
  // A page from the offset the first one named starts at it and carries the token's mask, then the rest of the events.
  expect(out[1]).toContain("from 7500");
  expect(out[1]).toContain("[secret masked]");
  expect(out[1]).toContain("after-token");
  expect(out[1]).not.toContain("ghp_");
  // A page that starts inside the token masks its head too: the page never carries the rest of the secret.
  expect(out[2]).toContain("after-token");
  expect(out[2]).not.toContain("ghp_");
  expect(out[2]).not.toContain("a".repeat(30));
  expect(out[3]).toContain("HARNESS-END");
  // Masking a token shrinks the text, so the page carries no bytes from after the raw range its cursor names.
  const shrunk = /Harness: harness\.log, \d+ bytes\n([\s\S]*?)\n\(…more: call again with file "harness" and from (\d+)\)/.exec(out[4] ?? "");
  expect(shrunk?.[1]?.length).toBeLessThan(8_000);
  expect(Number(shrunk?.[2])).toBe(8_000);
  // One file's page is capped at 8,000 characters, and the page names the offset for the next one.
  const capped = /Harness: harness\.log, \d+ bytes\n([\s\S]*?)\n\(…more: call again with file "harness" and from (\d+)\)/.exec(out[6] ?? "");
  expect(capped?.[1]?.length).toBe(8_000);
  expect(Number(capped?.[2])).toBe(8_000);
  // The events half prefers events.jsonl, and reads progress.jsonl when a run has no events.
  expect(out[5]).toContain("Events: progress.jsonl");
  expect(out[5]).toContain("progress-event");
  // A JSON document serialized inside a string escapes its quotes; the credential inside is masked too.
  expect(out[5]).toContain("[secret masked]");
  expect(out[5]).not.toContain("hunter2");
  expect(out[5]).not.toContain("zqx");
  // Every read asked the launcher for a bounded range, never the whole file.
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((q) => q.includes("from=") && q.includes("max="))).toBe(true);
});

test("run_log's cursor moves only over the text a mask-expanded page showed", async () => {
  const l = await fresh();
  const reader = await l.agent("reader");
  const target = await seed(l, reader);
  // A short JSON secret near the page end expands under masking: the reply shows fewer raw bytes than its 8,000-byte window,
  // and the cursor must stay with what it showed, so the marker on page two is not skipped.
  files.set(`${target.sandbox}/harness.log`, Buffer.from(`${"x".repeat(7_970)}{"password":"a"}MARKER${"y".repeat(1_000)}`));
  l.replyAs(reader, { events: calls(call("c1", "core__run_log", { run: target.run, file: "harness" })) }, { events: answer("Done.") });
  const asker = await l.task(reader, { title: "read a capped log" });
  await l.settled(asker);
  const [out] = l.calls(reader).map((c) => c.text);
  expect(out).toContain("[secret masked]");
  const body = /Harness: harness\.log, \d+ bytes\n([\s\S]*?)\n\(…more/.exec(out ?? "")?.[1];
  expect(body?.length).toBeLessThanOrEqual(8_000);
  expect(body?.length).toBeGreaterThan(7_000);
  // The page ended before the marker (it sits just after the secret); the next page must start before it, not at 8,000.
  expect(Number(/and from (\d+)\)/.exec(out ?? "")?.[1])).toBeLessThan(8_000);
});

test("run_log masks a value the install's vault holds, in its plain and its JSON-escaped spelling", async () => {
  const l = await fresh();
  const reader = await l.agent("reader");
  const target = await seed(l, reader);
  // A short vault value is ordinary text and stays; the long one is masked raw and escaped.
  files.set(`${target.sandbox}/harness.log`, Buffer.from(`${VAULT_SECRET}\n${JSON.stringify(VAULT_SECRET).slice(1, -1)}\nabc\n`));
  l.replyAs(reader, { events: calls(call("c1", "core__run_log", { run: target.run, file: "harness" })) }, { events: answer("Done.") });
  const asker = await l.task(reader, { title: "read a masked log" });
  await l.settled(asker);
  const [out] = l.calls(reader).map((c) => c.text);
  expect(out).toContain("[secret masked]");
  expect(out).not.toContain(VAULT_SECRET);
  expect(out).not.toContain(JSON.stringify(VAULT_SECRET).slice(1, -1));
  expect(out).toContain("abc");
});

test("run_log withholds another agent's harness unless the caller holds the run's read grants", async () => {
  const l = await fresh();
  const reader = await l.agent("reader");
  const other = await l.agent("other");
  await l.tool(other, "gh", "pr_read");
  const target = await seed(l, other);
  files.set(`${target.sandbox}/harness.log`, Buffer.from("github tool output\n"));
  files.set(`${target.sandbox}/progress.jsonl`, Buffer.from("progress-event\n"));
  const script = () =>
    l.replyAs(
      reader,
      { events: calls(call("c1", "core__run_log", { run: target.run }), call("c2", "core__run_log", { run: target.run, file: "harness" }), call("c3", "core__run_log", { run: target.run, file: "events" })) },
      { events: answer("Done.") },
    );
  script();
  await l.settled(await l.task(reader, { title: "read an ungranted log" }));
  const [both, harness, events] = l.calls(reader).map((c) => c.text);
  expect(both).toContain("progress-event");
  expect(both).toContain("withheld — you have no grant on gh");
  expect(both).not.toContain("github tool output");
  expect(harness).toContain("not_allowed");
  expect(harness).toContain("no grant on gh");
  expect(events).toContain("progress-event");
  // The same read grant on the connection makes the harness readable.
  await l.tool(reader, "gh", "pr_read");
  script();
  await l.settled(await l.task(reader, { title: "read a granted log" }));
  const granted = l.calls(reader).slice(3).map((c) => c.text);
  expect(granted[1]).toContain("github tool output");
  expect(granted[0]).not.toContain("withheld");
});

test("run_log reports a removed session folder as expired rather than a log it never wrote", async () => {
  const l = await fresh();
  const reader = await l.agent("reader");
  const target = await seed(l, reader);
  await l.q("update core.sandboxes set purged_done_at = now() where id = $1", [target.sandbox]);
  l.replyAs(reader, { events: calls(call("c1", "core__run_log", { run: target.run })) }, { events: answer("Done.") });
  await l.settled(await l.task(reader, { title: "read an expired log" }));
  const [out] = l.calls(reader).map((c) => c.text);
  expect(out).toContain("logs_expired");
  expect(out).toContain("no longer kept");
  expect(out).not.toContain("none this run wrote");
});

test("run_log refuses an unknown run, a run with no agent session, a check box and another workspace", async () => {
  const l = await fresh();
  const reader = await l.agent("reader");
  const target = await seed(l, reader);
  const noSession = await seed(l, reader, { sandbox: false });
  const check = await seed(l, reader, { kind: "check" });
  const runs = agentRuns({
    store: l.db.store,
    limits: async () => ({ dayUsd: 100, monthUsd: 1_000, taskUsd: 50 }),
    launcher: launcherClient({ url: "http://127.0.0.1:1", key: () => "launcher-key" }),
    boxUrl: "http://127.0.0.1:1",
    now: () => new Date(),
  });
  expect(await runs.log({ ws: l.ws, agent: reader }, "nope")).toMatchObject({ kind: "refused", code: "unknown_run" });
  expect(await runs.log({ ws: l.ws, agent: reader }, noSession.run)).toMatchObject({ kind: "refused", code: "unknown_run" });
  expect(await runs.log({ ws: l.ws, agent: reader }, check.run)).toMatchObject({ kind: "refused", code: "unknown_run" });
  // The same run read from a caller in another workspace is refused, never shown: the lookup is scoped to its workspace, so
  // another workspace's run is indistinguishable from an unknown id (attempt ids are unique only within a workspace).
  expect(await runs.log({ ws: WorkspaceId.parse(randomUUID()), agent: reader }, target.run)).toMatchObject({ kind: "refused", code: "unknown_run" });
});

test("the launcher client reads only the range it asks for", async () => {
  const seen: string[] = [];
  const fetchImpl = Object.assign(
    async (input: URL | RequestInfo) => {
      seen.push(String(input));
      return new Response(new Uint8Array(64), { headers: { "x-file-size": "9000000" } });
    },
    { preconnect: async () => undefined },
  );
  const client = launcherClient({
    url: "http://launcher.test",
    key: () => "k",
    fetchImpl,
  });
  expect(await client.read("sbx", "harness.log", 8_000, 64)).toEqual({ data: expect.any(Uint8Array), size: 9_000_000 });
  expect(seen[0]).toContain("/runs/sbx/files/harness.log?from=8000&max=64");
});

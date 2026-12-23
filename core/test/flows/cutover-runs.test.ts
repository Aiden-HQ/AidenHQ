import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { census, checkLegacy, importLegacy, stageCopy, transcript, verifyImport } from "../../src/cutover/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { dropImportedTemplate, importedWorld, KERNEL, type Imported } from "../cutover-world.ts";

setDefaultTimeout(60_000);

let open: Imported | undefined;
afterAll(dropImportedTemplate);
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe("run history and the vault map", () => {
  test("a finished run in the window imports as a finished attempt with its transcript, once; an older one is dropped", async () => {
    open = await importedWorld();
    const attempts = await open.q("select id, state, authority, work_item from core.attempts where id like 'import-run-%'");
    expect(attempts).toEqual([{ id: "import-run-j-recent", state: "done", authority: "external", work_item: "import-run-j-recent" }]);
    const outputs = await open.q("select output from core.model_outputs where work_item = 'import-run-j-recent' order by at, step");
    expect(outputs.map((o) => (o.output as { type: string }).type)).toEqual(["agentMessage", "mcpToolCall", "final"]);
    expect(outputs[1]?.output).toMatchObject({ kind: "imported", tool: "chat.send", text: "sent" });
    // History never acts: the item is ended, nothing is queued for it, no event was appended for it.
    expect(await open.q("select state, ended_at is not null as ended from core.work_items where id = 'import-run-j-recent'")).toEqual([{ state: "done", ended: true }]);
    // A tail run again changes nothing.
    await importLegacy(open.w.core.store, open.owner, open.src, "tail", { now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), only: ["runs"] });
    expect(await open.q("select count(*)::int as n from core.model_outputs where work_item = 'import-run-j-recent'")).toEqual([{ n: 3 }]);
  });

  test("a finished Paperclip heartbeat run imports with its excerpts; a running one is owed, not history", async () => {
    open = await importedWorld();
    const { pc } = open;
    await open.owner.pool.query(`create table cutover_pc.heartbeat_runs (id uuid primary key, agent_id uuid, issue_id uuid, status text, started_at timestamptz, finished_at timestamptz, created_at timestamptz, error text, stdout_excerpt text, stderr_excerpt text, usage_json jsonb, context_snapshot jsonb)`);
    // An issue-recovery run names its task only in its context.
    await open.owner.pool.query("insert into cutover_pc.heartbeat_runs values (gen_random_uuid(), $1, null, 'failed', now() - interval '2 hours', now() - interval '1 hour', now() - interval '2 hours', 'boom', 'said this', null, null, $3), (gen_random_uuid(), $1, $2, 'running', now(), null, now(), null, null, null, null, null), (gen_random_uuid(), $1, null, 'succeeded', now() - interval '3 hours', now() - interval '3 hours', now() - interval '3 hours', null, null, null, null, $4)", [pc.eng, pc.issue, JSON.stringify({ issueId: pc.issue }), JSON.stringify({ issueId: null })]);
    await importLegacy(open.w.core.store, open.owner, open.src, "tail", { now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), only: ["runs"] });
    const runs = await open.q("select state, why from core.attempts where id like 'import-pc-%'");
    expect(runs).toEqual([{ state: "failed", why: "boom" }]);
    expect(await open.q("select output->>'text' as text from core.model_outputs m join core.attempts a on a.work_item = m.work_item where a.id like 'import-pc-%'")).toEqual([{ text: "said this" }]);
    // Verification names a finished Paperclip run that was not carried.
    await open.q("delete from core.model_outputs where work_item like 'import-pc-%'");
    await open.q("delete from core.attempts where id like 'import-pc-%'");
    const report = await verifyImport(open.owner, open.src, { vault: open.vault });
    expect(report.checks.find((c) => c.name === "runs")?.detail).toContain("paperclip run");
  });

  test("the vault map carries what the new core reads by name and lists the rest", async () => {
    open = await importedWorld();
    expect(open.vault.get("openrouter_key")).toBe("sk-or-legacy");
    // The GitHub App legacy made goes where the new core's mint reads it.
    expect(open.vault.get("github-app/app_id")).toBe("12345");
    // A legacy file the new core reads under no name is legacy's own: nothing to carry, nothing to name.
    expect(await open.q("select ref, why from cutover.report where kind = 'vault'")).toEqual([]);
  });

  test("a job state the import has no mapping for stops the census", async () => {
    open = await importedWorld();
    open.mini.exec(KERNEL, "update jobs set state = 'zombie' where id = 'j-old'");
    expect((await census(open.src)).unclassified).toContainEqual({ store: KERNEL, table: "jobs.state:zombie" });
  });

  test("the check names an unset release, an unmapped connection and a wrong owner", async () => {
    open = await importedWorld();
    const { problems, notes } = await checkLegacy(open.src, { owner: "someone@example.test", manifests: new Map(), now: new Date() });
    expect(problems).toContainEqual(expect.stringContaining("release: LEGACY_RELEASE is not set"));
    expect(notes).toContainEqual("connections: legacy connection attesting: no module of the new core declares this connection");
    expect(problems).toContainEqual(expect.stringContaining("owner: --owner someone@example.test is not the legacy owner"));
  });

  test("a job cancelled before it had a log imports without a transcript", async () => {
    open = await importedWorld();
    open.mini.insert(KERNEL, "jobs", { id: "j-nolog", module: "dispatch", agent: open.pc.eng, task: open.pc.issue, engine: "codex-openrouter", pid: 0, log: "", dir: "", at: Date.now() - 60_000, jobcaps: "[]", observing: 0, live_input: 0, state: "cancelled", final: "" });
    await importLegacy(open.w.core.store, open.owner, open.src, "tail", { now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), runnerLogs: open.deps.logs, only: ["runs"] });
    expect(await open.q("select state, why, outcome->>'transcript' as t from core.attempts where id = 'import-run-j-nolog'")).toEqual([{ state: "failed", why: "cancelled", t: "missing" }]);
    expect(await open.q("select ref from cutover.report where kind = 'run-transcript'")).toEqual([]);
  });

  test("a run whose log the copy lacks is reported, and verification fails one that is not", async () => {
    open = await importedWorld();
    open.mini.insert(KERNEL, "jobs", { id: "j-lost", module: "dispatch", agent: open.pc.eng, task: open.pc.issue, engine: "codex-openrouter", pid: 0, log: "/x/gone.log", dir: "", at: Date.now() - 60_000, jobcaps: "[]", observing: 0, live_input: 0, state: "done", final: "" });
    await importLegacy(open.w.core.store, open.owner, open.src, "tail", { now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), runnerLogs: open.deps.logs, only: ["runs"] });
    expect(await open.q("select ref from cutover.report where kind = 'run-transcript'")).toEqual([{ ref: "j-lost" }]);
    await open.q("delete from cutover.report where kind = 'run-transcript'");
    const report = await verifyImport(open.owner, open.src, { vault: open.vault });
    expect(report.checks.find((c) => c.name === "runs")?.detail).toContain("run j-lost: imported without its transcript and not reported");
  });

  test("a run carried before its log was staged gets its whole transcript later", async () => {
    open = await importedWorld();
    open.mini.insert(KERNEL, "jobs", { id: "j-late", module: "dispatch", agent: open.pc.eng, task: open.pc.issue, engine: "codex-openrouter", pid: 0, log: "/x/WOR-9-9.log", dir: "", at: Date.now() - 60_000, jobcaps: "[]", observing: 0, live_input: 0, state: "done", final: "the end" });
    const run = () => importLegacy(open!.w.core.store, open!.owner, open!.src, "tail", { now: () => new Date(), settings: createSettings(open!.w.core.store, NO_MODULES), runnerLogs: open!.deps.logs, only: ["runs"] });
    await run();
    writeFileSync(join(open.deps.logs, "WOR-9-9.log"), `${JSON.stringify({ method: "item/completed", params: { item: { type: "agentMessage", id: "a", text: "first", completedAtMs: Date.now() - 50_000 } } })}\n`);
    await run();
    expect((await open.q("select output->>'text' as text from core.model_outputs where work_item = 'import-run-j-late' order by at, step")).map((r) => r.text)).toEqual(["first", "the end"]);
    expect(await open.q("select outcome->>'transcript' as t from core.attempts where id = 'import-run-j-late'")).toEqual([{ t: "carried" }]);
  });

  test("output Postgres JSON cannot hold is cleaned, and a literal backslash-u stays as written", async () => {
    open = await importedWorld();
    open.mini.insert(KERNEL, "jobs", { id: "j-nul", module: "dispatch", agent: open.pc.eng, task: open.pc.issue, engine: "codex-openrouter", pid: 0, log: "/x/WOR-8-8.log", dir: "", at: Date.now() - 60_000, jobcaps: "[]", observing: 0, live_input: 0, state: "done", final: "" });
    const line = JSON.stringify({ method: "item/completed", params: { item: { type: "commandExecution", id: "c", command: "git status -z", aggregatedOutput: "a\u0000b \\u0000 \ud800", exitCode: 0, completedAtMs: Date.now() - 50_000 } } });
    writeFileSync(join(open.deps.logs, "WOR-8-8.log"), `${line}\n`);
    await importLegacy(open.w.core.store, open.owner, open.src, "tail", { now: () => new Date(), settings: createSettings(open.w.core.store, NO_MODULES), runnerLogs: open.deps.logs, only: ["runs"] });
    expect(await open.q("select output->>'text' as text from core.model_outputs where work_item = 'import-run-j-nul'")).toEqual([{ text: "ab \\u0000 \ufffd" }]);
  });

  test("a copy that lands in the checkout is refused before anything is touched", async () => {
    open = await importedWorld();
    await expect(stageCopy({ from: open.mini.root, to: join(open.mini.root, "data"), now: new Date() })).rejects.toThrow("overlaps");
  });

  test("a codex log's items become outputs; another log keeps its tail", () => {
    const line = JSON.stringify({ method: "item/completed", params: { item: { type: "commandExecution", id: "c", command: "ls", aggregatedOutput: "a\n", exitCode: 0, completedAtMs: 5 } } });
    expect(transcript(`# x\n${line}\n{"broken`)).toEqual([{ at: 5, output: { kind: "imported", type: "commandExecution", command: "ls", exitCode: 0, text: "a\n" } }]);
    const claude = [{ type: "assistant", message: { content: [{ type: "text", text: "on it" }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } }, { type: "user", message: { content: [{ type: "tool_result", content: "a\u0000b\\u0000c\ud800" }] } }].map((l) => JSON.stringify(l)).join("\n");
    expect(transcript(claude).map((i) => i.output)).toEqual([
      { kind: "imported", type: "agentMessage", text: "on it" },
      { kind: "imported", type: "toolCall", tool: "Bash", arguments: '{"command":"ls"}' },
      { kind: "imported", type: "toolResult", text: "ab\\u0000c\ufffd" },
    ]);
    expect(transcript("plain opencode output")).toEqual([{ at: null, output: { kind: "imported", type: "log", text: "plain opencode output" } }]);
  });
});

import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { toolUnavailable } from "../../src/kinds/index.ts";
import { loadPrompts, PROMPT_IDS, PROMPTS_DIR } from "../../src/loop/index.ts";
import { withDb } from "../harness.ts";

test("a catalog tool a model can't call says why", () => {
  expect(toolUnavailable("mail", "send", { type: "object", properties: { to: { type: "string" } } })).toBeUndefined();
  expect(toolUnavailable("mail", "send", undefined)).toBeUndefined();
  expect(toolUnavailable("m".repeat(40), "t".repeat(30), undefined)).toContain("is not 1-64 of a-z");
  expect(toolUnavailable("mail", "send", { type: "frobnicate" })).toContain("its input schema cannot be read");
});

test("prompt rev changes with content", () => {
  const shipped = loadPrompts(PROMPTS_DIR);
  for (const id of PROMPT_IDS) {
    expect(shipped[id].text.trim().length).toBeGreaterThan(0);
    expect(shipped[id].rev).toMatch(/^[0-9a-f]{12}$/);
  }

  const dir = mkdtempSync(join(tmpdir(), "prompts-"));
  try {
    cpSync(PROMPTS_DIR, dir, { recursive: true });
    const before = loadPrompts(dir);
    expect(before.loop.rev).toBe(shipped.loop.rev);

    writeFileSync(join(dir, "loop.md"), `${readFileSync(join(dir, "loop.md"), "utf8")}\nOne more line.\n`);
    const after = loadPrompts(dir);
    expect(after.loop.rev).not.toBe(before.loop.rev);
    for (const id of PROMPT_IDS) if (id !== "loop") expect(after[id].rev).toBe(before[id].rev);

    rmSync(join(dir, "advisor.md"));
    expect(() => loadPrompts(dir)).toThrow(join(dir, "advisor.md"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function loopDb() {
  const db = await withDb();
  const ws = randomUUID();
  await db.store.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const agent = (await db.store.pool.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id;
  return { db, ws, agent };
}

test("loop columns default safely", async () => {
  const { db, ws, agent } = await loopDb();
  try {
    const [a] = (await db.store.pool.query("select handbook, skills, effort, models, max_parallel, chat_task from core.agents where id = $1", [agent])).rows;
    expect(a).toEqual({ handbook: "", skills: [], effort: null, models: {}, max_parallel: 1, chat_task: null });
    await db.store.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [ws]);
    const [t] = (await db.store.pool.query("select description, input_schema, fenced from core.tools where workspace_id = $1", [ws])).rows;
    expect(t).toEqual({ description: "", input_schema: { type: "object" }, fenced: true });
    await expect(db.store.pool.query("update core.agents set max_parallel = 11 where id = $1", [agent])).rejects.toThrow();
  } finally {
    await db.drop();
  }
});

test("memory fact over 500 chars is rejected by the database", async () => {
  const { db, ws, agent } = await loopDb();
  try {
    const note = (fact: string) => db.store.pool.query("insert into core.memory (workspace_id, agent_id, fact, src) values ($1, $2, $3, 'test')", [ws, agent, fact]);
    await note("x".repeat(500));
    await expect(note("x".repeat(501))).rejects.toThrow();
  } finally {
    await db.drop();
  }
});

test("one context per work item", async () => {
  const { db, ws, agent } = await loopDb();
  try {
    const task = (await db.store.pool.query("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{\"kind\":\"system\"}', 'owner') returning id", [ws, agent])).rows[0].id;
    await db.store.pool.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'work:1', $2, $3, 0, 1, 'work:1')", [ws, agent, task]);
    await db.store.pool.query("insert into core.context_prefixes (workspace_id, rev, instructions, tools) values ($1, 'r1', 'be brief', '[]'), ($1, 'r2', 'be long', '[]')", [ws]);
    const put = (rev: string) =>
      db.store.pool.query("insert into core.contexts (workspace_id, work_item, prefix_rev, tail) values ($1, 'work:1', $2, '{}') on conflict do nothing", [ws, rev]);
    await put("r1");
    await put("r2");
    expect((await db.store.pool.query("select prefix_rev from core.contexts where workspace_id = $1", [ws])).rows).toEqual([{ prefix_rev: "r1" }]);
  } finally {
    await db.drop();
  }
});

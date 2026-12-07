import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { migrate } from "../../src/store/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";

// 0087 marks the chats an upgraded instance already holds: the channel chats, and the closed or handed-back chats the base
// listed by their `chat:<agent key>` marker, each held by the agent it names. A reassigned channel chat is no longer one.

let db: Awaited<ReturnType<typeof emptyDb>> | undefined;
afterEach(async () => {
  await db?.drop();
  db = undefined;
});

test("0087 marks channel chats and marker-listed chats, and clears a channel pointer whose task was reassigned", async () => {
  db = await emptyDb();
  // The schema as the base had it: every migration before 0087.
  const base = mkdtempSync(join(tmpdir(), "chats-migration-"));
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && f < "0087")) cpSync(new URL(f, migrationsDir), join(base, f));
  await migrate(db.store, pathToFileURL(`${base}/`));

  const ws = crypto.randomUUID();
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => db!.store.tx(async (tx) => (await tx.query(sql, p)).rows as T[]);
  await q("insert into core.workspaces (id) values ($1)", [ws]);
  const agent = async (key: string) => (await q<{ id: string }>("insert into core.agents (workspace_id, key, name, model) values ($1, $2, $2, 'm') returning id", [ws, key]))[0]!.id;
  const [aiden, max] = [await agent("aiden"), await agent("max")];
  let n = 0;
  const task = async (assignee: string | null, title: string) =>
    (await q<{ id: string }>("insert into core.tasks (workspace_id, number, title, body, assignee_agent_id, created_by, created_authority) values ($1, $2, $3, '', $4, '{\"kind\":\"system\"}', 'owner') returning id", [ws, ++n, title, assignee]))[0]!.id;
  const channel = await task(aiden, "channel chat");
  const marked = await task(aiden, "an earlier chat");
  const markedElsewhere = await task(max, "marked for aiden, held by max");
  const moved = await task(aiden, "max's channel chat, reassigned to aiden");
  const plain = await task(aiden, "plain task");
  await q("update core.agents set chat_task = $2 where id = $1", [aiden, channel]);
  await q("update core.agents set chat_task = $2 where id = $1", [max, moved]);
  for (const t of [marked, markedElsewhere]) await q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, 'chat:aiden', $2)", [ws, t]);

  await migrate(db.store, migrationsDir);
  const chat = async (t: string) => (await q<{ chat_agent: string | null }>("select chat_agent from core.tasks where id = $1", [t]))[0]?.chat_agent;
  expect(await chat(channel)).toBe(aiden);
  expect(await chat(marked)).toBe(aiden);
  // A marker alone never moves a chat to an agent that does not hold it, and a plain task stays one.
  expect(await chat(markedElsewhere)).toBeNull();
  expect(await chat(plain)).toBeNull();
  // Max's channel chat now belongs to Aiden: it is no chat, and Max's pointer is cleared so its next message makes a new one.
  expect(await chat(moved)).toBeNull();
  const pointers = await q<{ key: string; chat_task: string | null }>("select key, chat_task from core.agents order by key");
  expect(pointers).toEqual([{ key: "aiden", chat_task: channel }, { key: "max", chat_task: null }]);
});

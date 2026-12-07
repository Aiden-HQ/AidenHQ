import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { migrate } from "../../src/store/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";

// The thread-chat columns and their unique index: two tasks cannot name one conversation, a task with no conversation may.

let db: Awaited<ReturnType<typeof emptyDb>> | undefined;
afterEach(async () => {
  await db?.drop();
  db = undefined;
});

test("one task per conversation, enforced by the partial unique index, and the notice's thread destination", async () => {
  db = await emptyDb();
  await migrate(db.store, migrationsDir);
  const ws = crypto.randomUUID();
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => db!.store.tx(async (tx) => (await tx.query(sql, p)).rows as T[]);
  await q("insert into core.workspaces (id) values ($1)", [ws]);
  const agent = (await q<{ id: string }>("insert into core.agents (workspace_id, key, name, model) values ($1, 'aide', 'Aide', 'm') returning id", [ws]))[0]!.id;
  const task = (conversation: string | null, n: number) =>
    q<{ id: string }>(
      "insert into core.tasks (workspace_id, number, title, body, assignee_agent_id, created_by, created_authority, chat_agent, conversation, conversation_channel, conversation_thread, conversation_url) values ($1, $2, 'Chat', '', $3, '{\"kind\":\"system\"}', 'owner', $3, $4, $5, $6, $7) returning id",
      [ws, n, agent, conversation, conversation && "C0TEAM123", conversation && "100.1", conversation && "https://example.slack.com/archives/C0TEAM123/p1001"],
    );
  const first = (await task("attesting|acct|C0TEAM123|100.1", 1))[0]!.id;
  // A second task for the same conversation is refused by the index; the task that found it first stands.
  await expect(task("attesting|acct|C0TEAM123|100.1", 2)).rejects.toThrow();
  // A DM chat and a Board chat name no conversation: any number of those.
  await task(null, 3);
  await task(null, 4);
  // Another agent in the same thread keeps its own chat.
  const other = (await q<{ id: string }>("insert into core.agents (workspace_id, key, name, model) values ($1, 'other', 'Other', 'm') returning id", [ws]))[0]!.id;
  await q("insert into core.tasks (workspace_id, number, title, body, assignee_agent_id, created_by, created_authority, chat_agent, conversation, conversation_channel, conversation_thread, conversation_url) values ($1, 5, 'Chat', '', $2, $3::jsonb, 'owner', $2, 'attesting|acct|C0TEAM123|100.1', 'C0TEAM123', '100.1', 'https://example.slack.com/archives/C0TEAM123/p1001')", [ws, other, JSON.stringify({ kind: "system" })]);
  const rows = await q("select id, conversation_thread from core.tasks where workspace_id = $1 order by number", [ws]);
  expect(rows.map((r) => r.conversation_thread)).toEqual(["100.1", null, null, "100.1"]);
  expect(rows[0]?.id).toBe(first);
  // A notice carries the thread its reply goes to.
  const notice = await q("insert into core.notices (workspace_id, source, dedupe_key, kind, text, to_channel, to_thread, state) values ($1, 'core:x', 'k', 'reply', 'hi', 'C0TEAM123', '100.1', 'queued') returning to_channel, to_thread", [ws]);
  expect(z.object({ to_channel: z.string(), to_thread: z.string() }).parse(notice[0])).toEqual({ to_channel: "C0TEAM123", to_thread: "100.1" });
});

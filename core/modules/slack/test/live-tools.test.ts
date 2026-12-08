import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../../src/modhost/index.ts";
import { accountsSynced, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

// The live tools the bound agents and the chief of staff read: who the owner is in each connected workspace, and the channel note
// that only a task that is a thread of that channel may write. Synthetic ids against a fake Slack.
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });
const CHANNEL = "C0CHAN001";

async function world(): Promise<HostWorld> {
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-live-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  const net = {
    ...netPolicy(),
    request: async (url: URL, o: { headers: Record<string, string> }) => {
      if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
      if (url.pathname === "/api/auth.test") return reply(o.headers["authorization"] === "Bearer xoxb-bot-token" ? { ok: true, team_id: "T1", user_id: "UBOT", user: "aiden", bot_id: "B1" } : { ok: false, error: "invalid_auth" });
      return reply({ ok: true });
    },
  };
  const x = await hostWorld({ dirs: { official }, net });
  if (!x.host.registry.modules.has("slack")) throw new Error(`slack did not load: ${JSON.stringify([...x.host.registry.refused])}`);
  await accountsSynced(x);
  return x;
}
const tool = (x: HostWorld, name: string, input: unknown, ref?: unknown) =>
  x.host.workers.invoke("slack", `tool:slack_live.${name}`, input, 20_000, { bound: { connection: "slack_live", account: "default" }, ...(ref ? { ref: ref as never } : {}) });

test("slack_owner lists each connected workspace with the owner's user there and the prefix its live event ids carry", async () => {
  h = await world();
  const sql = (q: string, p: unknown[] = []) => h!.db.owner.pool.query(q, p);
  // Nothing signed in and no bot: no owner and no workspace.
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: null, workspaces: [] } });
  await sql("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'slack', 'slack', 'src_slack_live_tools') on conflict do nothing", [h.ws]);
  await sql("insert into core.source_accounts (workspace_id, source, account, live_since, disconnected_at) values ($1, 'slack', 'a-home', now(), null), ($1, 'slack', 'a-other', now(), null), ($1, 'slack', 'a-gone', now(), now())", [h.ws]);
  await sql("insert into mod_slack.teams (account, team, user_id) values ('a-home', 'T1', 'UOWNER'), ('a-other', 'T2', 'UOTHER'), ('a-gone', 'T3', 'UGONE')");
  // No bot yet: every connected workspace is an extra one, its ids namespaced by team, and the owner is the account signed in; a disconnected account is no workspace.
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: "UOWNER", workspaces: [{ team_id: "T1", user_id: "UOWNER", prefix: "T1:" }, { team_id: "T2", user_id: "UOTHER", prefix: "T2:" }] } });
  // With the bot in T1, that workspace's ids carry no prefix.
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: "UOWNER", workspaces: [{ team_id: "T1", user_id: "UOWNER", prefix: "" }, { team_id: "T2", user_id: "UOTHER", prefix: "T2:" }] } });
  // Signed in only to another workspace: the bot's own workspace has no owner id there, never that other workspace's.
  await sql("delete from mod_slack.teams where account = 'a-home'");
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: "UOTHER", workspaces: [{ team_id: "T1", user_id: null, prefix: "" }, { team_id: "T2", user_id: "UOTHER", prefix: "T2:" }] } });
});

test("channel_memory is written only from a task that is a thread of that channel, by the channel's bound agent", async () => {
  h = await world();
  const sql = (q: string, p: unknown[] = []) => h!.db.owner.pool.query(q, p);
  const agent = await h.agent("aria");
  const task = await h.task(agent);
  const elsewhere = await h.task(agent);
  await sql("insert into mod_slack.bindings (channel, agent) values ($1, $2)", [CHANNEL, agent]);
  await sql("update core.tasks set conversation = 'slack:x', conversation_channel = $2, conversation_thread = '1.1' where id = $1", [task, CHANNEL]);
  await sql("update core.tasks set conversation = 'slack:y', conversation_channel = 'C0OTHER01', conversation_thread = '2.2' where id = $1", [elsewhere]);
  // A colleague's mention is an ordinary task marked with the conversation it came in by: a thread of that channel too.
  const colleague = await h.task(agent);
  await sql("insert into core.task_markers (workspace_id, task_id, marker) values ($1, $2, $3)", [h.ws, colleague, `summon:slack:slack|default|${CHANNEL}|3.3:aria`]);
  const ref = (t: string) => ({ ws: h!.ws, agent, task: t, attempt: "a1", fence: 1, authority: "owner" });
  const note = { channel: CHANNEL, note: "Standup is at ten.", base_revision: 0 };
  // A task that is no thread of any channel, or of another one, writes nothing.
  const plain = await h.task(agent);
  expect(await tool(h, "channel_memory", note, ref(plain))).toMatchObject({ why: expect.stringContaining(`only from a task that is a thread of ${CHANNEL}`) });
  expect(await tool(h, "channel_memory", note, ref(elsewhere))).toMatchObject({ why: expect.stringContaining(`only from a task that is a thread of ${CHANNEL}`) });
  expect((await sql("select count(*)::int as n from mod_slack.channel_memory")).rows[0]?.n).toBe(0);
  // A thread of that channel writes it, and a stale revision is still refused.
  expect(await tool(h, "channel_memory", note, ref(task))).toEqual({ ok: true, value: { channel: CHANNEL, revision: 1 } });
  expect(await tool(h, "channel_memory", note, ref(task))).toMatchObject({ why: expect.stringContaining("stale") });
  // So does the task a colleague's mention in that channel's thread opened.
  expect(await tool(h, "channel_memory", { ...note, note: "Standup moved.", base_revision: 1 }, ref(colleague))).toEqual({ ok: true, value: { channel: CHANNEL, revision: 2 } });
});

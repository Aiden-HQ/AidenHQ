import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../../src/modhost/index.ts";
import { accountsSynced, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

// The live tool the chief of staff reads: who the owner is in each connected workspace. Synthetic ids against a fake Slack.
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });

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

test("slack_owner lists each connected workspace with the owner's user there and the prefix its event ids carry", async () => {
  h = await world();
  const sql = (q: string, p: unknown[] = []) => h!.db.owner.pool.query(q, p);
  // Nothing signed in and no bot: no owner and no workspace.
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: null, workspaces: [] } });
  await sql("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'slack', 'slack', 'src_slack_live_tools') on conflict do nothing", [h.ws]);
  await sql("insert into core.source_accounts (workspace_id, source, account, live_since, disconnected_at) values ($1, 'slack', 'a-home', now(), null), ($1, 'slack', 'a-other', now(), null), ($1, 'slack', 'a-gone', now(), now())", [h.ws]);
  await sql("insert into mod_slack.teams (account, team, user_id) values ('a-home', 'T1', 'UOWNER'), ('a-other', 'T2', 'UOTHER'), ('a-gone', 'T3', 'UGONE')");
  // No bot yet: every connected workspace is an extra one, its ids namespaced by team, and the owner is the account signed in; a disconnected account is no workspace.
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: "UOWNER", workspaces: [{ team_id: "T1", user_id: "UOWNER", prefix: "T1:", resource_prefix: "T1:" }, { team_id: "T2", user_id: "UOTHER", prefix: "T2:", resource_prefix: "T2:" }] } });
  // With the bot in T1, that workspace's conversations carry no prefix.
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: "UOWNER", workspaces: [{ team_id: "T1", user_id: "UOWNER", prefix: "T1:", resource_prefix: "" }, { team_id: "T2", user_id: "UOTHER", prefix: "T2:", resource_prefix: "T2:" }] } });
  // Signed in only to another workspace: the bot's own workspace has no owner id there, never that other workspace's.
  await sql("delete from mod_slack.teams where account = 'a-home'");
  expect(await tool(h, "slack_owner", {})).toEqual({ ok: true, value: { user_id: "UOTHER", workspaces: [{ team_id: "T1", user_id: null, prefix: "T1:", resource_prefix: "" }, { team_id: "T2", user_id: "UOTHER", prefix: "T2:", resource_prefix: "T2:" }] } });
});

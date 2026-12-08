import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../../src/modhost/index.ts";
import { registrySettingsPorts } from "../../../src/runtime/settings-host.ts";
import { checkSecret } from "../../../src/settings/authority.ts";
import { accountsSynced, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import envelopes from "./tapes/envelopes.json" with { type: "json" };

// A button press and a slash command as Slack sends them over HTTP, through the kernel's signed webhook route into the
// real Slack module in its worker: the events it logs, and where each response_url ends up.
const SIGNING = "slack-signing-secret";
const TEAM = "T1";
// The sign-in's name in the kernel (the default account), not Slack's team id.
const ACCOUNT = "default";
const RESPONSE_URLS = ["https://hooks.slack.com/actions/T1/2/secret", "https://hooks.slack.com/commands/T1/1/secret"];

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });
const sign = (ts: string, body: string) => `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${body}`).digest("hex")}`;
const post = (url: string, raw: string, type = "application/x-www-form-urlencoded") => {
  const ts = String(Math.floor(Date.now() / 1000));
  return fetch(`${url}/slack/events`, { method: "POST", headers: { "content-type": type, "x-slack-request-timestamp": ts, "x-slack-signature": sign(ts, raw) }, body: raw });
};

test("a signed button press and slash command become slack.action and slack.command events, once each", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  // The Web API: the bot's token names the home team.
  const net = {
    ...netPolicy(),
    request: async (url: URL, o: { headers: Record<string, string> }) => {
      // The bot's token and the signed-in account's both name the workspace (team T1).
      if (url.pathname === "/api/auth.test") return reply(["Bearer xoxb-bot-token", "Bearer user-token"].includes(o.headers["authorization"] ?? "") ? { ok: true, team_id: TEAM, url: "https://acme.slack.com/", user_id: "UOWNER" } : { ok: false, error: "invalid_auth" });
      // The MCP server (the tool refresh lists its tools) is out of reach at once, rather than a reply that never streams.
      if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
      // The bot sees only its own DM with the owner.
      if (url.pathname === "/api/conversations.info") return reply(o.headers["authorization"] === "Bearer xoxb-bot-token" && url.searchParams.get("channel") === "D0" ? { ok: true, channel: { id: "D0", is_im: true, user: "UOWNER" } } : { ok: false, error: "channel_not_found" });
      // The scope list the account's reconcile asks for: no conversations.
      return reply({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
    },
  };
  h = await hostWorld({ dirs: { official }, net, http: true, credentials: { [`slack/${ACCOUNT}`]: { authorization: "Bearer user-token" } } });
  h.vault.put("secrets/slack/slack_signing_secret", SIGNING);
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  expect((await h.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
  await accountsSynced(h);
  // The account is signed in (its sign-in saved, as a completed one leaves it), so the kernel's account sync keeps it; its
  // first reconcile makes the worker learn which Slack team it is.
  await h.db.owner.pool.query("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, 'slack', $2, true) on conflict do nothing", [h.ws, ACCOUNT]);
  await h.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', $2, '2020-01-01') on conflict do nothing", [h.ws, ACCOUNT]);
  // The scheduler's own reconcile ran once at start, before these rows existed, and next runs a minute on: ask for it now.
  expect(await h.core.sources?.reconcile(h.ws, "slack", ACCOUNT)).toBeUndefined();
  await until("the worker learns the account's team", async () => (await h?.db.owner.pool.query("select 1 from mod_slack.teams where account = $1 and team = $2", [ACCOUNT, TEAM]))?.rowCount === 1);
  // An account that signed in to the team earlier and is no longer reconciled (alphabetically first) does not take its events.
  await h.db.owner.pool.query("insert into mod_slack.teams (account, team, learned_at) values ('aaa-gone', $1, now() - interval '1 day')", [TEAM]);
  // The Board saves the signing secret only because the module declares it, in the shape Slack issues.
  const ports = registrySettingsPorts(h.ws, () => h?.core.modules);
  expect(await checkSecret(h.ws, { module: "slack", name: "slack_signing_secret", op: "set", value: "0123456789abcdef0123456789abcdef" }, ports)).toBeUndefined();
  expect(await checkSecret(h.ws, { module: "slack", name: "slack_signing_secret", op: "set", value: "not a signing secret" }, ports)).toMatchObject({ code: "invalid" });
  const url = h.core.http?.url;
  if (!url) throw new Error("the webhook listener did not start");

  const events = (kind: string) => h?.q("select source, source_id, kind, actor, body from events.log where source = 'slack' and kind = $1", [kind]) ?? Promise.resolve([]);
  const button = envelopes.button.http.raw;

  // The owner pairs: the Board's one-time code, DM'd to the bot from the owner's own account. The DM itself is never logged.
  const minted = await h.host.pairing.mint("slack");
  if (!("expires_at" in minted)) throw new Error(minted.why);
  const dm = (channel: string, ts: string) => JSON.stringify({ type: "event_callback", team_id: TEAM, event_id: `Ev${ts}`, event: { type: "message", channel, channel_type: "im", user: "UOWNER", text: minted.code, ts } });
  // Sent to someone else (seen through the owner's own account's events): the code is not used.
  expect((await post(url, dm("D9", "1701000400.000100"), "application/json")).status).toBe(200);
  await until("the stray code is set aside", async () => (await h?.db.owner.pool.query("select 1 from mod_slack.pending_pairs"))?.rowCount === 0 && (await h?.q("select 1 from events.log where kind = 'slack.pair'"))?.length === 1);
  expect(await h.q("select identity from core.connection_owners where connection = 'slack'")).toEqual([]);
  expect((await post(url, dm("D0", "1701000500.000100"), "application/json")).status).toBe(200);
  await until("the owner is paired", async () => (await h?.q("select identity from core.connection_owners where connection = 'slack'"))?.[0]?.identity === "UOWNER");
  expect(JSON.stringify(await h.q("select body from events.log where source = 'slack'"))).not.toContain(minted.code);
  expect((await post(url, button)).status).toBe(200);
  await until("the action event is logged", async () => (await events("slack.action")).length === 1);
  const [action] = await events("slack.action");
  expect(action).toMatchObject({ source_id: "default/action:789.012.def", actor: { externalId: "UOWNER", attestedOwner: true } });
  expect(action?.actor).toMatchObject({ externalId: "UOWNER" });
  expect(action?.body).toMatchObject({
    connection: "slack",
    id: "action:789.012.def",
    data: { action: "answer", value: "yes", channel: "D0", message_ts: "1701000700.000300", trigger: "789.012.def", message: { text: "Ship it?", blocks: [{ type: "section", text: { type: "mrkdwn", text: "Ship it?" } }] } },
  });

  // The press's response_url is a capability: it is kept in the module's schema, never in the log.
  const responses = async () => (await h?.db.owner.pool.query("select trigger, url from mod_slack.responses order by trigger"))?.rows.map((r) => `${r.trigger} ${r.url}`);
  const pairs = await responses();
  expect(pairs).toEqual(["789.012.def https://hooks.slack.com/actions/T1/2/secret"]);

  // The same press again adds no second event.
  expect((await post(url, button)).status).toBe(200);
  const slash = envelopes.slash.http.raw;
  expect((await post(url, slash)).status).toBe(200);
  await until("the command event is logged", async () => (await events("slack.command")).length === 1);
  const [command] = await events("slack.command");
  expect(command).toMatchObject({ source_id: "default/command:123.456.abc" });
  expect(command?.body).toMatchObject({ text: "channels", data: { command: "/aiden", channel: "C1", trigger: "123.456.abc" } });
  expect(await events("slack.action")).toHaveLength(1);
  expect((await post(url, slash)).status).toBe(200);
  expect(await events("slack.command")).toHaveLength(1);

  const log = JSON.stringify(await h.q("select * from events.log where source = 'slack'"));
  for (const u of RESPONSE_URLS) expect(log).not.toContain(u);
  expect(log).not.toContain("response_url");
  expect(await responses()).toEqual(["123.456.abc https://hooks.slack.com/commands/T1/1/secret", "789.012.def https://hooks.slack.com/actions/T1/2/secret"]);
}, 30_000);

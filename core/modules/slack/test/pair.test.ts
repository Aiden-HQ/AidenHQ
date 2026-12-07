import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../../src/modhost/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { declsOf, setupFlows } from "../../../src/runtime/board.ts";
import { noteEvent } from "../src/pair.ts";

// The owner pairs with the bot by sending it a code in a DM. The setup page gets the link that opens that DM (no code in it), and,
// once a code has gone a minute unused, what the module can see of why: the bot token, the socket, what reached the bot.
let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });

test("the pairing link opens the bot's DM without the code, and a stalled code says what was seen", async () => {
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-pair-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  const net = {
    ...netPolicy(),
    request: async (url: URL, o: { headers: Record<string, string> }) => {
      if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
      if (url.pathname === "/api/auth.test") return reply(o.headers["authorization"] === "Bearer xoxb-bot-token" ? { ok: true, team_id: "T1", user_id: "UBOT", user: "aiden", bot_id: "B1" } : { ok: false, error: "invalid_auth" });
      if (url.pathname === "/api/bots.info") return reply({ ok: true, bot: { app_id: "A1" } });
      return reply({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
    },
  };
  h = await hostWorld({ dirs: { official }, net });
  expect((await h.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
  expect(await h.host.pairing.status("slack")).toEqual({ paired: false });
  // The bot's tile waits for the pairing; the sign-in tile (an owner who only reads Slack) never does.
  const decls = declsOf(h.host.registry.modules.values(), undefined);
  expect(decls.find((d) => d.name === "slack_bot")?.pairs).toBe("slack");
  expect(decls.find((d) => d.name === "slack")?.pairs).toBeUndefined();

  // No bot token saved: the code still comes, for the owner to send by hand.
  const bare = await h.host.pairing.mint("slack");
  if (!("expires_at" in bare)) throw new Error(bare.why);
  expect(bare.link).toBeUndefined();

  const saved = () => (setupFlows(h!.host, "slack") ?? []).flatMap((f) => f.steps.filter((x) => "saved" in x && x.saved).map((x) => `${f.id}.${x.id}`));
  expect(saved()).toEqual([]);
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  // The setup page opens past the steps whose secret is saved (a value is never sent, only that there is one).
  expect(saved()).toEqual(["slack-bot.slack_live_bot_token", "slack-bot-http.slack_live_bot_token"]);
  const minted = await h.host.pairing.mint("slack");
  if (!("expires_at" in minted)) throw new Error(minted.why);
  expect(minted.link).toBe("https://slack.com/app_redirect?app=A1&team=T1&tab=messages");
  expect(minted.link_label).toBe("Open the DM with @aiden");
  expect(minted.link).not.toContain(minted.code);
  // A fresh code is not stalled.
  expect(await h.host.pairing.status("slack")).toEqual({ paired: false });

  // A minute on, nothing has reached the bot. Each look below is a new code that has gone a minute unused (what the module saw is
  // asked again only every 15 seconds for one code).
  const stalled = async () => {
    const m = await h!.host.pairing.mint("slack");
    if (!("expires_at" in m)) throw new Error(m.why);
    await h!.db.owner.pool.query("update core.pairing_codes set expires_at = expires_at - interval '2 minutes' where connection = 'slack' and used_at is null");
    const s = await h!.host.pairing.status("slack");
    if ("kind" in s) throw new Error(s.why);
    return s.stalled?.observed;
  };
  expect(await stalled()).toEqual([
    "Slack accepts the bot token (@aiden, workspace T1)",
    "The app-level token isn't saved yet: the bot's setup asks for it before the code can arrive",
    "Slack (your account) isn't connected to the bot's workspace: the bot takes its events through that sign-in",
    "The socket to Slack is not connected",
    "No Slack event has reached the bot since the code was shown",
  ]);
  // The same code asked again at once answers from what was seen, not from a new call to Slack.
  await h.db.owner.pool.query("update mod_slack.pair_watch set event_at = now()");
  const again = await h.host.pairing.status("slack");
  expect("stalled" in again ? again.stalled?.observed.at(-1) : undefined).toBe("No Slack event has reached the bot since the code was shown");
  await h.db.owner.pool.query("update mod_slack.pair_watch set event_at = null");

  // With the app-level token saved and the workspace signed in, those two lines go; a socket flag whose holder went quiet is not "connected".
  h.vault.put("secrets/slack/slack_live_app_token", "xapp-1-test-app-level-token");
  await h.db.owner.pool.query("insert into mod_slack.teams (account, team) values ('default', 'T1')");
  await h.db.owner.pool.query("update mod_slack.pair_watch set socket_up = true");
  expect(await stalled()).toEqual(["Slack accepts the bot token (@aiden, workspace T1)", "The socket to Slack is not connected", "No Slack event has reached the bot since the code was shown"]);
  // A sign-in mapping not renewed for an hour has no account behind it.
  await h.db.owner.pool.query("update mod_slack.teams set learned_at = now() - interval '2 hours'");
  expect((await stalled())?.[1]).toBe("Slack (your account) isn't connected to the bot's workspace: the bot takes its events through that sign-in");
  await h.db.owner.pool.query("update mod_slack.teams set learned_at = now()");
  await h.db.owner.pool.query("insert into mod_slack.socket_holder (team, account, beat_at) values ('T1', 'default', now())");
  expect((await stalled())?.[1]).toBe("The socket to Slack is connected");

  // Slack events reached it, but no DM; then a DM; the bot never receives what was in them.
  const watch = { db: { query: async (sql: string, p?: unknown[]) => {
        const r = await h!.db.owner.pool.query(sql.replace("pair_watch", "mod_slack.pair_watch"), p);
        return { rows: r.rows, rowCount: r.rowCount ?? 0 };
      } } };
  await noteEvent(watch, { event: { type: "app_mention", channel_type: "channel" } });
  const seen = async () => (await stalled())?.at(-1);
  expect(await seen()).toBe("Slack events reached the bot since the code was shown, but none was a DM");
  await noteEvent(watch, { event: { type: "message", channel_type: "im", text: "secret words" } });
  expect(await seen()).toBe("A DM reached the bot since the code was shown");
  await h.db.owner.pool.query("update mod_slack.pair_watch set refused_at = now()");
  expect(await seen()).toBe("The bot got a code that didn't work: make a new code and paste it alone, exactly as shown");
  expect(JSON.stringify((await h.db.owner.pool.query("select * from mod_slack.pair_watch")).rows)).not.toContain("secret words");
}, 60_000);

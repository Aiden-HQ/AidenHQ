// `send_notice` on the real kernel: the notice queue's system write over the `slack_bot` connection, against a fake
// Slack API. A notice with no thread goes to the owner's command DM; one naming the thread the owner asked in goes there,
// through the entry the conversation came in by (an agent's own app, when it was that app's DM). The module keeps Slack's
// real host, so the kernel lets its declared secrets out: the fake vendor stands in for slack.com by forwarding.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { recordNotice, type OwnerNotice } from "../../../src/events/index.ts";
import { boardPart } from "../../../src/board/index.ts";
import { netPolicy } from "../../../src/modhost/index.ts";
import { fakeHttp } from "../../../test/fakes/http-vendor.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeHttp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
  posts.length = 0;
});

const here = new URL("..", import.meta.url).pathname;
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-slack-notice-"));
  cpSync(here, join(dir, "slack"), { recursive: true, filter: (p) => !p.includes("/test") });
  const file = join(dir, "slack", "manifest.yaml");
  // The stand-in board is all this test needs of a sibling; the manifest is kept as shipped.
  const text = readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n");
  writeFileSync(file, text);
  mkdirSync(join(dir, "board", "schemas"), { recursive: true });
  writeFileSync(join(dir, "board", "schemas", "reach.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: board\ntitle: board\ndescription: A stand-in for the board module.\npoints:\n  reach: { schema: schemas/reach.json }\n");
  return dir;
}

// Every `chat.postMessage` the fake Slack received, with the token it was sent as: `auth.test` calls share the vendor.
const posts: { authorization: string | undefined; body: { channel: string; thread_ts?: string; text?: string; markdown_text?: string; blocks?: unknown[]; username?: string } }[] = [];
const body = () => z.object({ channel: z.string(), thread_ts: z.string().optional(), text: z.string().optional(), markdown_text: z.string().optional(), blocks: z.array(z.unknown()).optional() }).parse(posts.at(-1)?.body);
let n = 0;
const notice = (x: HostWorld, n2: OwnerNotice) => x.db.store.tx((tx) => recordNotice(tx, x.ws, { source: "core", key: `n:${++n}`, actor: { kind: "system" }, notice: n2 }));
const pass = (x: HostWorld) => x.core.pass();

test("a notice goes to the owner's DM, and a threaded reply to that thread's channel", async () => {
  vendor = await fakeHttp();
  const agent = { key: "ada", name: "Ada" };
  // An app-level token, built from parts: a credential-shaped literal in the tree fails the credential scan.
  const appAuth = `xapp-${"a".repeat(30)}`;
  h = await hostWorld({
    instance: { agentRules: { [agent.key]: "You answer your own Slack threads." } },
    dirs: { official: root() },
    livenessMs: 10_000,
    parts: { board: boardPart },
    withBoard: { listen: { port: 0 }, origin: "https://board.example" },
    // slack.com is forwarded to the fake vendor, which records every post.
    net: {
      ...netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }),
      request: async (url: URL, r: { method: string; headers: Record<string, string>; body?: Buffer }) => {
        if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
        if (url.pathname === "/api/chat.postMessage") posts.push({ authorization: r.headers["authorization"], body: JSON.parse(r.body?.toString() || "{}") });
        const body = r.body === undefined ? undefined : new Uint8Array(r.body);
        const res = await fetch(`${vendor!.url}${url.pathname}${url.search}`, { method: r.method, headers: r.headers, ...(body ? { body } : {}) });
        return { status: res.status, headers: {}, body: Buffer.from(await res.text()) };
      },
    },
    credentials: { "slack_user/default": { authorization: "Bearer xoxp-test" }, "slack_bot/default": { authorization: "Bearer xoxb-test" }, "slack_app/ada": { authorization: "Bearer xoxb-ada" } },
    // An agent's post is reviewed: the verdict is the test's.
    review: async () => ({ decision: "approve" as const, reason: "test" }),
  });
  const x = h;
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_bot'", [x.ws]);
  await x.db.owner.pool.query("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', 'UOWNER')", [x.ws]);
  // The module's schema is applied a moment after it loads; the owner's command DM is recorded in it.
  await until("the Slack module's schema is applied", async () => (await x.q("select 1 from pg_tables where schemaname = 'mod_slack' and tablename = 'owner_dm'")).length === 1);
  await x.db.owner.pool.query('insert into "mod_slack".owner_dm (owner, channel) values ($1, $2)', ["UOWNER", "D0OWNER1"]);
  vendor.state.answer = () => ({ status: 200, body: { ok: true, ts: "1.2" } });

  // What an agent's own Slack app would see on its DM thread: the bot that received it answers, not the instance bot.
  vendor.state.answer = (r) => (r.path === "/api/auth.test" ? { status: 200, body: { ok: true, user_id: "UBOT" } } : { status: 200, body: { ok: true, ts: "1.2" } });
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_app'", [x.ws]);
  await x.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: appAuth, bot_token: "xoxb-ada" } }));
  await x.db.owner.pool.query('insert into "mod_slack".agent_apps (agent, app_id, bot_user, team, state) values ($1, $2, $3, $4, \'connected\')', ["ada", "A0ADA", "UBOT", "T1"]);

  await notice(x, { kind: "alert", text: "**Prod** is down: [#7](#/t/T-7), told to <!channel>.", questions: ["Page <!here>", "Wait"] });
  await until("the DM notice is sent", async () => (await pass(x), posts.length === 1));
  expect(body()).toMatchObject({
    channel: "D0OWNER1",
    text: "Prod is down: #7, told to < !channel>.\n1. Page < !here>\n2. Wait",
    blocks: [{ type: "header" }, { type: "markdown", text: "**Prod** is down: [#7](https://board.example/#/t/T-7), told to < !channel>." }, { type: "markdown", text: "1. Page < !here>\n2. Wait" }],
  });
  expect(body()).not.toHaveProperty("thread_ts");

  // The owner asked in a thread: the answer lands there, on that channel.
  await notice(x, { kind: "reply", text: "Here it is.", via: "slack", channel: "C0TEAM123", thread: "1712345678.123456" });
  await until("the threaded reply is sent", async () => (await pass(x), posts.length === 2));
  expect(body()).toMatchObject({ channel: "C0TEAM123", thread_ts: "1712345678.123456", text: "Here it is." });
  expect(posts.at(-1)?.authorization).toBe("Bearer xoxb-test");

  // A DM thread that came in through an agent's own Slack app: the reply goes out as that app, whose bot is in the DM.
  const posted = posts.length;
  await notice(x, { kind: "reply", text: "**Answered** here, not <!here>.", via: "slack", channel: "D0ADA123", thread: "1712345678.999999", entry: "slack:app:A0ADA" });
  await until("the app's threaded reply is sent", async () => (await pass(x), posts.length === posted + 1));
  expect(body()).toMatchObject({ channel: "D0ADA123", thread_ts: "1712345678.999999", text: "Answered here, not < !here>.", blocks: [{ type: "markdown", text: "**Answered** here, not < !here>." }] });
  expect(posts.at(-1)?.authorization).toBe("Bearer xoxb-ada");

  // A summoned reply through the bot (someone reached Ada there): in the summons' thread, under Ada's name, signed for her.
  const ada = await x.agent("ada");
  await x.q("update core.agents set name = 'Ada' where id = $1", [ada]);
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_bot', 'summon_reply')", [x.ws, ada]);
  let result: unknown;
  x.bodies.set(ada, async (a) => ((result = await a.tool("reply", { connection: "slack_bot", tool: "summon_reply", args: { conversation: "slack|default|C0TEAM123|1712345678.123456|slack:bot", message: "C0TEAM123:1712345678.200000", text: "The build is [green](#/t/T-8)." } })), {}));
  const before = posts.length;
  await x.task(ada);
  expect(await until("the summoned reply", async () => result, 20_000)).toMatchObject({ kind: "ok" });
  expect(posts).toHaveLength(before + 1);
  expect(posts.at(-1)?.body).toMatchObject({ channel: "C0TEAM123", thread_ts: "1712345678.123456", username: "Ada" });
  expect(body().markdown_text).toStartWith("The build is [green](https://board.example/#/t/T-8).\n\n");
  expect(posts.at(-1)?.authorization).toBe("Bearer xoxb-test");

  // The owner's own summons answered from their account: their sign-in posts, in the thread, signed, and only into the conversation
  // the run's own chat is for, whatever the caller names.
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_user'", [x.ws]);
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_user', 'summon_reply')", [x.ws, ada]);
  const mine = { conversation: "slack|default|C0TEAM123|1712345678.123456", message: "C0TEAM123:1712345678.123456", text: "On it, as me." };
  // The bot's own leg failed on the same attempt: the kernel's proof that the owner's account is the fallback.
  const botFailed = (a: { attempt: string; task: string; agent: string }, args: unknown) => {
    const given = z.object({ conversation: z.string(), message: z.string() }).parse(args);
    return x.db.owner.pool.query(
      `insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, account, args, digest, effect_key, authority, state, outcome, unreached)
       values ($1, $2, $3, $4, 'slack_bot', 'summon_reply', 'default', $5, 'test', $6, 'owner', 'failed', '"channel_not_found"', true)`,
      [x.ws, a.attempt, a.task, a.agent, JSON.stringify({ ...given, text: "test" }), `test:bot-failed:${a.attempt}`],
    );
  };
  const asOwner = async (args: unknown, chat?: { channel: string; thread: string }, o: { botFailed?: boolean } = {}) => {
    let r: unknown;
    x.bodies.set(ada, async (a) => {
      if (chat) await x.db.owner.pool.query("update core.tasks set conversation_channel = $2, conversation_thread = $3 where id = $1", [a.task, chat.channel, chat.thread]);
      if (o.botFailed) await botFailed(a, args);
      r = await a.tool("owner-reply", { connection: "slack_user", tool: "summon_reply", args });
      return {};
    });
    await x.task(ada);
    return until("the owner-account reply", async () => r, 20_000);
  };
  const sent = posts.length;
  // A task that is no chat of that conversation, and another conversation than the chat's, send nothing.
  expect(await asOwner(mine)).toMatchObject({ kind: "refused" });
  expect(await asOwner({ ...mine, conversation: "slack|default|C0OTHER99|1712345678.123456", message: "C0OTHER99:1712345678.123456" }, { channel: "C0TEAM123", thread: "1712345678.123456" })).toMatchObject({ kind: "refused" });
  expect(posts).toHaveLength(sent);
  // An agent's own app is never the owner's to answer; and a conversation that came in through the instance's bot is the owner's
  // only as the kernel's fallback, after the bot's own leg failed. The bot here is connected, so a direct reply is refused: the
  // bot's leg was not tried.
  expect(await asOwner({ ...mine, conversation: `${mine.conversation}|slack:app:A0ADA` }, { channel: "C0TEAM123", thread: "1712345678.123456" })).toMatchObject({ kind: "refused" });
  expect(posts).toHaveLength(sent);
  expect(await asOwner({ ...mine, conversation: `${mine.conversation}|slack:bot` }, { channel: "C0TEAM123", thread: "1712345678.123456" })).toMatchObject({ kind: "refused" });
  expect(posts).toHaveLength(sent);
  // Once the bot's leg has failed on that conversation, the owner's account answers it (the kernel's fallback).
  expect(await asOwner({ ...mine, conversation: `${mine.conversation}|slack:bot` }, { channel: "C0TEAM123", thread: "1712345678.123456" }, { botFailed: true })).toMatchObject({ kind: "ok" });
  // The owner's own conversation is the same chain: its bot leg must fail first too.
  expect(await asOwner(mine, { channel: "C0TEAM123", thread: "1712345678.123456" })).toMatchObject({ kind: "refused" });
  expect(posts).toHaveLength(sent + 1);
  expect(await asOwner(mine, { channel: "C0TEAM123", thread: "1712345678.123456" }, { botFailed: true })).toMatchObject({ kind: "ok" });
  expect(posts).toHaveLength(sent + 2);
  expect(posts.at(-1)?.authorization).toBe("Bearer xoxp-test");
  expect(posts.at(-1)?.body).toMatchObject({ channel: "C0TEAM123", thread_ts: "1712345678.123456" });
  expect(posts.at(-1)?.body).not.toHaveProperty("username");
  expect(body().markdown_text).toStartWith("On it, as me.\n\n");

  // The agent's timeline chat (no conversation of its own) answers in a DM its own filed claim names, and in no other.
  const dm = { conversation: "slack|default|D0SHARED1|", message: "D0SHARED1:1712345700.000100", text: "Back in the DM." };
  const claimed = async (args: unknown, o: { botFailed?: boolean } = {}) => {
    let r: unknown;
    x.bodies.set(ada, async (a) => {
      await x.db.owner.pool.query("update core.tasks set conversation_channel = null, conversation_thread = null where id = $1", [a.task]);
      await x.db.owner.pool.query("delete from core.summon_claims where conversation = 'slack|default|D0SHARED1|'");
      await x.db.owner.pool.query("insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, state, task_id) values ($1, 'slack', 'slack|default|D0SHARED1|', 'D0SHARED1:1712345700.000100', $2, 'filed', $3)", [x.ws, ada, a.task]);
      if (o.botFailed) await botFailed(a, args);
      r = await a.tool("owner-reply", { connection: "slack_user", tool: "summon_reply", args });
      return {};
    });
    await x.task(ada);
    return until("the timeline chat's reply", async () => r, 20_000);
  };
  const before2 = posts.length;
  expect(await claimed({ ...dm, conversation: "slack|default|D0OTHER11|", message: "D0OTHER11:1712345700.000100" })).toMatchObject({ kind: "refused" });
  expect(await claimed({ ...dm, conversation: `${dm.conversation}|slack:bot` })).toMatchObject({ kind: "refused" });
  expect(posts).toHaveLength(before2);
  expect(await claimed(dm, { botFailed: true })).toMatchObject({ kind: "ok" });
  expect(posts.at(-1)?.body).toMatchObject({ channel: "D0SHARED1" });
  expect(posts.at(-1)?.body).not.toHaveProperty("thread_ts");
  expect(posts.at(-1)?.authorization).toBe("Bearer xoxp-test");
}, 60_000);

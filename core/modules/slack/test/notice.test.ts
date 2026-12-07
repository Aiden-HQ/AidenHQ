// `send_notice` on the real kernel: the notice queue's system write over the `slack_bot` connection, against a fake
// Slack API. A notice with no thread goes to the owner's command DM; one naming the thread the owner asked in goes there.
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { recordNotice, type OwnerNotice } from "../../../src/events/index.ts";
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
});

const here = new URL("..", import.meta.url).pathname;
function root(base: string, host: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-slack-notice-"));
  cpSync(here, join(dir, "slack"), { recursive: true, filter: (p) => !p.includes("/test") });
  const file = join(dir, "slack", "manifest.yaml");
  const text = readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n").replaceAll("base: https://slack.com/api", `base: "${base}/api"`).replaceAll("- slack.com", `- "${host}"`);
  writeFileSync(file, text);
  mkdirSync(join(dir, "board", "schemas"), { recursive: true });
  writeFileSync(join(dir, "board", "schemas", "reach.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(dir, "board", "manifest.yaml"), "protocol: 2\nname: board\ntitle: board\ndescription: A stand-in for the board module.\npoints:\n  reach: { schema: schemas/reach.json }\n");
  return dir;
}

const body = () => {
  const last = vendor?.seen.at(-1);
  return z.object({ channel: z.string(), thread_ts: z.string().optional(), text: z.string() }).parse(JSON.parse(last?.body.toString() ?? "{}"));
};
let n = 0;
const notice = (x: HostWorld, n2: OwnerNotice) => x.db.store.tx((tx) => recordNotice(tx, x.ws, { source: "core", key: `n:${++n}`, actor: { kind: "system" }, notice: n2 }));
const pass = (x: HostWorld) => x.core.pass();

test("a notice goes to the owner's DM, and a threaded reply to that thread's channel", async () => {
  vendor = await fakeHttp();
  const host = `127.0.0.1:${vendor.port}`;
  const agent = { key: "ada", name: "Ada" };
  h = await hostWorld({
    instance: { agentRules: { [agent.key]: "You answer your own Slack threads." } },
    dirs: { official: root(vendor.url, host) },
    livenessMs: 10_000,
    net: netPolicy({ allow: [host], allowHttp: true }),
    credentials: { "slack_bot/default": { authorization: "Bearer xoxb-test" }, "slack_app/ada": { authorization: "Bearer xoxb-ada" } },
  });
  const x = h;
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_bot'", [x.ws]);
  await x.db.owner.pool.query("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', 'UOWNER')", [x.ws]);
  await x.db.owner.pool.query('insert into "mod_slack".owner_dm (owner, channel) values ($1, $2)', ["UOWNER", "D0OWNER1"]);
  vendor.state.answer = () => ({ status: 200, body: { ok: true, ts: "1.2" } });

  // What an agent's own Slack app would see on its DM thread: the bot that received it answers, not the instance bot.
  vendor.state.answer = (r) => (r.path === "/api/auth.test" ? { status: 200, body: { ok: true, user_id: "UBOT" } } : { status: 200, body: { ok: true, ts: "1.2" } });
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'slack_app'", [x.ws]);
  await x.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: "xapp-ada-012345678901234567890123456789", bot_token: "xoxb-ada" } }));
  await x.db.owner.pool.query('insert into "mod_slack".agent_apps (agent, app_id, bot_user, team, state) values ($1, $2, $3, $4, \'connected\')', ["ada", "A0ADA", "UBOT", "T1"]);

  await notice(x, { kind: "alert", text: "Prod is down." });
  await until("the DM notice is sent", async () => (await pass(x), vendor!.seen.length === 1));
  expect(body()).toMatchObject({ channel: "D0OWNER1", text: "Prod is down." });
  expect(body()).not.toHaveProperty("thread_ts");

  // The owner asked in a thread: the answer lands there, on that channel.
  await notice(x, { kind: "reply", text: "Here it is.", via: "slack", channel: "C0TEAM123", thread: "1712345678.123456" });
  await until("the threaded reply is sent", async () => (await pass(x), vendor!.seen.length === 2));
  expect(body()).toMatchObject({ channel: "C0TEAM123", thread_ts: "1712345678.123456", text: "Here it is." });
  expect(vendor.seen.at(-1)?.headers.authorization).toBe("Bearer xoxb-test");

  // A DM thread that came in through an agent's own Slack app: the reply goes out as that app, whose bot is in the DM.
  const posted = vendor.seen.length;
  await notice(x, { kind: "reply", text: "Answered here.", via: "slack", channel: "D0ADA123", thread: "1712345678.999999", entry: "slack:app:A0ADA" });
  await until("the app's threaded reply is sent", async () => (await pass(x), vendor!.seen.length === posted + 1));
  expect(body()).toMatchObject({ channel: "D0ADA123", thread_ts: "1712345678.999999", text: "Answered here." });
  expect(vendor.seen.at(-1)?.headers.authorization).toBe("Bearer xoxb-ada");
}, 60_000);

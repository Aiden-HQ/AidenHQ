// The hosted Connect (`slack_events: http`, hosted.ts): one Slack v2 install gives the owner's reads and the instance's bot. The bot
// token is saved (awaited) before the sign-in answers, and never lands in the owner's workspace record.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, it } from "bun:test";
import { HOSTED_ENDPOINTS, hostedAuthorize, saveBotToken, withBot, BOT_TOKEN_FILE } from "../src/hosted.js";
import { HOSTED_BOT_SCOPES, READ_SCOPES, slackAnswer } from "../src/slack.js";
import { workspaces } from "../src/workspaces.js";

const REDIRECT = "https://aiden-ada.example.com/slack/callback";
const exchanged: URLSearchParams[] = [];
const slack = (async (url: string | URL, init?: RequestInit) => {
  const path = new URL(String(url)).pathname;
  if (path.endsWith("/oauth.v2.access")) {
    exchanged.push(new URLSearchParams(String(init?.body)));
    return Response.json({ ok: true, access_token: "xoxb-bot-token-1234567890", team: { id: "TACME" }, authed_user: { id: "UA", access_token: "xoxp-owner", scope: "search:read.public" } });
  }
  if (path.endsWith("/auth.test")) return Response.json({ ok: true, team: "Acme", url: "https://acme.slack.com/", user_id: "UA", team_id: "TACME" });
  return Response.json({ ok: true });
}) as unknown as typeof fetch;

it("one Connect saves the owner's reads and the bot's token, awaited, and keeps the bot out of the workspace record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slack-hosted-"));
  let saved = "";
  const w = workspaces({
    stateDir: dir, mcpUrl: "http://127.0.0.1:9/mcp", log: pino({ level: "silent" }), clientId: () => "111.111",
    hosted: { clientSecret: () => "client-secret", authorize: hostedAuthorize, saveBot: async (t) => { await new Promise((r) => setTimeout(r, 5)); saved = t; await saveBotToken(dir)(t); } },
    oauth: { boardUrl: "https://aiden-ada.example.com", endpoints: HOSTED_ENDPOINTS, scopes: { supported: READ_SCOPES, recommended: ["search:read.public"], separator: "," }, resource: false, tokenAnswer: (json) => withBot(slackAnswer(json), json) },
    readScopes: ["search:read.public"], reads: [], hooks: () => ({}), fetchImpl: slack,
  });
  const { url } = await w.auth.signIn!.start(REDIRECT, ["search:read.public"]);
  const u = new URL(url);
  expect(u.origin + u.pathname).toBe("https://slack.com/oauth/v2/authorize");
  expect(u.searchParams.get("user_scope")).toBe("search:read.public");
  expect(u.searchParams.get("scope")).toBe(HOSTED_BOT_SCOPES.join(","));
  expect(u.searchParams.get("redirect_uri")).toBe(REDIRECT);

  await w.auth.signIn!.finish(u.searchParams.get("state")!, "code");
  // The exchange carried the app's client secret; the bot token was saved before finish returned.
  expect(exchanged[0]!.get("client_secret")).toBe("client-secret");
  expect(saved).toBe("xoxb-bot-token-1234567890");
  expect(readFileSync(join(dir, BOT_TOKEN_FILE), "utf8")).toBe("xoxb-bot-token-1234567890");
  // The workspace record holds the owner's token only.
  expect(w.file.get("TACME")).toMatchObject({ access_token: "xoxp-owner", user_id: "UA" });
  expect(JSON.stringify(w.file.data())).not.toContain("xoxb-");
});

it("saves the bot token through the kernel's state route where this process has a key", async () => {
  const posts: { url: string; body: string }[] = [];
  const kernel = (async (url: string | URL, init?: RequestInit) => (posts.push({ url: String(url), body: String(init?.body) }), Response.json({ version: "1" }))) as unknown as typeof fetch;
  await saveBotToken("/nonexistent", { key: "module-key", url: "http://kernel", fetchImpl: kernel })("xoxb-new");
  expect(posts).toEqual([{ url: `http://kernel/v1/state/${BOT_TOKEN_FILE}`, body: "xoxb-new" }]);
});

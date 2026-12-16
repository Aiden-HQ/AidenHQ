import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, writeDigest } from "@aidenhq/core-sdk";
import { createExecutor, resolveConnections } from "../../../src/modhost/index.ts";
import { slackPost } from "../src/main.ts";

// `slack_live.post`'s legs through the real executor and the real manifest: the bot's refusals that prove it can't reach the
// conversation (and only those) are marked so the kernel tries the owner's account, and the owner's leg needs the sign-in's
// optional `post` scopes before any request leaves.
const WS = "00000000-0000-4000-8000-000000000000";
const BOARD = "https://board.example";
const POST = ["chat:write", "im:write", "mpim:write"];

function manifest() {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.manifest;
}

// One write of the leg: `answer` is Slack's body for each request; `token` false holds no credential; `scopes` the sign-in's grant.
async function send(o: { connection: "slack_bot" | "slack_user"; tool: string; channel: string; answer?: (path: string) => unknown; token?: boolean; scopes?: string[] }) {
  const m = manifest();
  const args = { channel: o.channel, text: "Shipped.\n\nSent by Ada from [AidenHQ](https://aidenhq.ai)" };
  const rendered = slackPost(args);
  const account = o.connection === "slack_user" ? "T1" : null;
  const row = { id: "w1", task_id: null, origin: { kind: "system" }, state: "intent", outcome: null, claimant: null, connection: o.connection, tool: o.tool, account, args, rendered, digest: "", effect_key: "e1", authority: "owner", signed: null, offered: true, drift: null, signs: null };
  row.digest = writeDigest(row);
  const store = { pool: { query: async (sql: string) => (sql.includes("from core.writes") ? { rows: [row] } : { rows: [{}] }) } };
  const paths: string[] = [];
  const executor = createExecutor({
    store: store as never,
    ws: WS as never,
    registry: { connection: (n: string) => resolveConnections([{ name: "slack", tier: "official", manifest: m } as never], () => undefined).get(n) } as never,
    workers: {} as never,
    mcp: {} as never,
    net: {
      allowHttp: true,
      request: async (url: URL) => {
        paths.push(url.pathname);
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(o.answer?.(url.pathname) ?? { ok: true, ts: "1.2" })) };
      },
    } as never,
    credentials: { headers: async () => (o.token === false ? undefined : { authorization: "Bearer xoxb-token" }) } as never,
    creds: { accounts: async () => [{ account: "T1", isDefault: true }], grantedScopes: async () => o.scopes, get: async () => ({ account: "T1", value: "xoxp-token" }) } as never,
    vault: {} as never,
    board: BOARD,
  });
  const out = await executor.execute({ ws: WS as never, writeId: "w1" as never, connection: o.connection, tool: o.tool, ...(account ? { account } : {}), args, rendered, effectKey: "e1" });
  return { out, paths };
}

describe("slack_live.post's legs", () => {
  test("the routed post names the bot first and the owner's account second, each signing the text", () => {
    const send = manifest().connections?.slack_live?.sends?.post;
    expect(send).toMatchObject({ signs: "text", route: { first: "slack_bot.slack_post", then: "slack_user.post" } });
  });

  test("only the bot's reach refusals, a dead bot token, or no bot token at all, are marked unreached", async () => {
    for (const error of ["not_in_channel", "channel_not_found", "cannot_dm_bot", "not_allowed_token_type", "invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"]) {
      expect((await send({ connection: "slack_bot", tool: "slack_post", channel: "C0PRIVATE", answer: () => ({ ok: false, error }) })).out).toMatchObject({ outcome: "failed", unreached: true });
    }
    for (const error of ["msg_too_long", "is_archived", "restricted_action", "missing_scope"]) {
      const { out } = await send({ connection: "slack_bot", tool: "slack_post", channel: "C0PRIVATE", answer: () => ({ ok: false, error }) });
      expect(out).toMatchObject({ outcome: "failed" });
      expect("unreached" in out).toBe(false);
    }
    expect((await send({ connection: "slack_bot", tool: "slack_post", channel: "C0PRIVATE", token: false })).out).toMatchObject({ outcome: "failed", unreached: true });
  });

  test("a DM the bot opened and then could not post in stays unknown", async () => {
    const { out, paths } = await send({ connection: "slack_bot", tool: "slack_post", channel: "U0PERSON", answer: (p) => (p.endsWith("conversations.open") ? { ok: true, channel: { id: "D0DM" } } : { ok: false, error: "not_in_channel" }) });
    expect(paths).toEqual(["/api/conversations.open", "/api/chat.postMessage"]);
    expect(out).toMatchObject({ outcome: "unknown" });
  });

  test("the owner's leg refuses before any request without the sign-in's post scopes, naming where to tick them", async () => {
    const { out, paths } = await send({ connection: "slack_user", tool: "post", channel: "C0PRIVATE", scopes: ["search:read.public"] });
    expect(paths).toEqual([]);
    const why = out.outcome === "failed" ? out.error : "";
    expect(why).toContain("Post and reply as you");
    expect(why).toContain("Change access");
    expect(why).toContain(`${BOARD}/#/connections?connect=slack`);
  });

  test("with the post scopes the owner's leg posts, opening a DM with a user first", async () => {
    expect(await send({ connection: "slack_user", tool: "post", channel: "C0PRIVATE", scopes: POST })).toMatchObject({ out: { outcome: "delivered" }, paths: ["/api/chat.postMessage"] });
    const dm = await send({ connection: "slack_user", tool: "post", channel: "U0PERSON", scopes: POST, answer: (p) => (p.endsWith("conversations.open") ? { ok: true, channel: { id: "D0DM" } } : { ok: true, ts: "1.2" }) });
    expect(dm).toMatchObject({ out: { outcome: "delivered" }, paths: ["/api/conversations.open", "/api/chat.postMessage"] });
  });
});

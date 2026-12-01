import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { relay } from "../src/relay.js";
import { postAt, postedMessage, postedStore } from "../src/posted.js";

it("remembers what it posted for an agent: its ts for 7 days, its words only while the send is in flight, a scheduled one until delivered", () => {
  const dir = mkdtempSync(join(tmpdir(), "posted-"));
  let t = 1_000_000_000_000;
  const p = postedStore(join(dir, "p.json"), () => t);
  p.record("C1", "5.5");
  expect(p.has("C1", "5.5")).toBe(true);
  expect(p.has("C1", "6.6")).toBe(false);
  expect(postedStore(join(dir, "p.json"), () => t).has("C1", "5.5")).toBe(true);
  // In flight: matched by its words, whatever Slack's markup did to them, in that channel only; then no more.
  p.sending("C1", "Booked! cc [Aria](https://x)");
  expect(p.has("C1", "9.9", "booked cc Aria https x")).toBe(true);
  expect(p.has("C2", "9.9", "booked cc Aria https x")).toBe(false);
  t += 41_000;
  expect(p.has("C1", "9.9", "booked cc Aria https x")).toBe(false); // the owner typing the same words later is the owner's
  // Scheduled for a week on: still known when it is delivered about its time, not another message.
  const due = t / 1000 + 7 * 86_400;
  p.scheduled("C1", due);
  t += 7 * 86_400_000;
  expect(p.has("C1", String(due + 3))).toBe(true);
  expect(p.has("C1", String(due + 600))).toBe(false);
  expect(p.has("C2", String(due + 3))).toBe(false);
  expect(postAt("1900000000")).toBe(1900000000);
  expect(postAt("2030-01-01T00:00:00Z")).toBe(1893456000);
  expect(postAt("2030-01-01T09:00:00")).toBeUndefined(); // no offset: not guessed
  t += 2 * 86_400_000;
  expect(p.has("C1", String(due + 3))).toBe(false);
  expect(postedMessage({ content: [{ type: "text", text: '{"channel":"C3","ts":"2.2","text":"see https://x.slack.com/archives/C1/p1700000000123456"}' }] })).toEqual({ channel: "C3", ts: "2.2" }); // echoed text is not the answer
  expect(postedMessage({ content: [{ type: "text", text: "Sent https://x.slack.com/archives/C1/p1700000000123456" }] })).toEqual({ channel: "C1", ts: "1700000000.123456" });
  expect(postedMessage({ content: [{ type: "text", text: '{"channel":"C2","ts":"1.2"}' }] })).toEqual({ channel: "C2", ts: "1.2" });
});

it("lends slack-live each workspace's reads and whose it is, never the token, and only with its key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  const upstream: string[] = [];
  const slack = (async (url: string, init: RequestInit) => {
    upstream.push(`${url} ${(init.headers as Record<string, string>).authorization}${init.body ? ` ${init.body}` : ""}`);
    return new Response(JSON.stringify({ ok: true, messages: [] }), { headers: { "retry-after": "3" } });
  }) as typeof fetch;
  const teams: Record<string, string> = { T1: "xoxp-owner", T2: "xoxp-other" };
  const purged: string[] = [];
  const route = relay({
    key: "k",
    account: (team) => { const id = team ?? "T1"; return teams[id] ? { team_id: id, user_id: `U-${id}`, headers: async () => ({ authorization: `Bearer ${teams[id]}` }), posted: postedStore(join(dir, `p-${id}.json`)) } : undefined; },
    workspaces: () => ({ primary: "T1", workspaces: Object.keys(teams).map((team_id) => ({ team_id })), removed: ["T3"] }),
    purged: async (t) => (purged.push(t), true),
    primary: async () => true,
    provenance: () => false,
    fetchImpl: slack,
  });
  const server = createServer(async (req, res) => void ((await route(req, res)) || res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = (path: string, key = "k") => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
  const post = (path: string, body: unknown, key = "k") => fetch(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    expect(await (await get("/internal/owner")).json()).toEqual({ user_id: "U-T1", team_id: "T1" });
    expect(await (await get("/internal/owner?team=T2")).json()).toEqual({ user_id: "U-T2", team_id: "T2" });
    expect((await get("/internal/owner?team=T9")).status).toBe(409);
    const read = await get("/internal/slack/conversations.history?channel=C1&oldest=1");
    expect(await read.json()).toEqual({ ok: true, messages: [] });
    expect(read.headers.get("retry-after")).toBe("3");
    // `team` picks the sign-in and never reaches Slack.
    await get("/internal/slack/conversations.history?channel=C1&team=T2");
    expect(upstream).toEqual(["https://slack.com/api/conversations.history?channel=C1&oldest=1 Bearer xoxp-owner", "https://slack.com/api/conversations.history?channel=C1 Bearer xoxp-other"]);
    expect((await get("/internal/slack/chat.postMessage")).status).toBe(404);
    expect((await get("/internal/owner", "wrong")).status).toBe(401);
    expect(upstream).toHaveLength(2);
    // The two writes (summoning): a fixed shape, as the owner, only with the key; nothing else gets through.
    const posted = await post("/internal/post-message", { channel: "C1", text: "hi", thread_ts: "1.2", as_user: false, token: "x" });
    expect(await posted.json()).toEqual({ ok: true, messages: [] });
    await post("/internal/add-reaction", { channel: "C1", timestamp: "1.2", name: "eyes" });
    expect(upstream.slice(2)).toEqual([
      `https://slack.com/api/chat.postMessage Bearer xoxp-owner {"channel":"C1","text":"hi","unfurl_links":false,"unfurl_media":false,"thread_ts":"1.2"}`,
      `https://slack.com/api/reactions.add Bearer xoxp-owner {"channel":"C1","timestamp":"1.2","name":"eyes"}`,
    ]);
    expect((await post("/internal/post-message", { text: "no channel" })).status).toBe(400);
    expect((await post("/internal/post-message", { channel: "C1", text: "x" }, "wrong")).status).toBe(401);
    expect((await get("/internal/post-message")).status).toBe(405);
    expect(upstream).toHaveLength(4);
    expect(await (await get("/internal/workspaces")).json()).toEqual({ primary: "T1", workspaces: [{ team_id: "T1" }, { team_id: "T2" }], removed: ["T3"] });
    expect((await post("/internal/workspaces/purged?team=T3", {})).status).toBe(200);
    expect(purged).toEqual(["T3"]);
    // Clearing the bot's flag names no team; purging a workspace's rows always does.
    expect(await (await post("/internal/primary", {})).json()).toEqual({ ok: true, bound: true });
    expect((await post("/internal/workspaces/purged", {})).status).toBe(400);
  } finally {
    server.close();
  }
});

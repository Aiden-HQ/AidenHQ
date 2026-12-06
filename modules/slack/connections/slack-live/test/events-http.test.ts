// Slack's events over signed HTTP (events-http.ts, `slack_events: http`): refused unless Slack signed them, and acked only once
// the event is durably stored, so a retry after a failed intake delivers it once.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { expect, it } from "bun:test";
import { slackEvents } from "../src/events-http.js";
import { handleEnvelope } from "../src/socket.js";
import { once } from "../src/once.js";
import { kv, openDb } from "@aidenhq/sdk/sqlite";

const SECRET = "signing-secret";
const quiet = { info() {}, warn() {}, error() {} } as never;
const sign = (raw: string, ts: number, secret = SECRET) => `v0=${createHmac("sha256", secret).update(`v0:${ts}:${raw}`).digest("hex")}`;

async function receiver(over: { forward?: (e: unknown) => Promise<void>; now?: number; accept?: (b: Record<string, unknown>) => Promise<boolean> } = {}) {
  const store = kv(openDb(":memory:"));
  const seen = once(store);
  const delivered: unknown[] = [];
  const captured: unknown[] = [];
  // As main.ts forwards an addressed event: once per event id, its mark set only after a successful intake.
  const forward = over.forward ?? (async (e: unknown) => void delivered.push(e));
  const route = () => ({ receiver: { to: "*", entry: "slack:bot" } }) as never;
  const handle = handleEnvelope({ store, log: quiet, route, capture: (e) => void captured.push(e), forward: (e) => seen((e as { id: string }).id, () => forward(e)) });
  const server = createServer(slackEvents({ signingSecret: () => SECRET, handle, ...(over.accept ? { accept: over.accept } : {}), ...(over.now ? { now: () => over.now! } : {}) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/slack/events`;
  const post = (body: string, { ts = Math.floor((over.now ?? Date.now()) / 1000), type = "application/json", signature, headers = {} }: { ts?: number; type?: string; signature?: string; headers?: Record<string, string> } = {}) =>
    fetch(url, { method: "POST", body, headers: { "content-type": type, "x-slack-request-timestamp": String(ts), "x-slack-signature": signature ?? sign(body, ts), ...headers } });
  return { post, delivered, captured, close: () => server.close() };
}
const mention = JSON.stringify({ type: "event_callback", event_id: "Ev1", api_app_id: "A1", team_id: "T1", event: { type: "app_mention", channel: "C1", ts: "1700000000.000100", user: "U2", text: "<@UBOT> status of the pilot?" } });

it("an event is acked only after durable intake and delivered once; the ingress tap sees only acked envelopes", async () => {
  let failures = 1;
  const stored: unknown[] = [];
  const r = await receiver({ forward: async (e) => { if (failures-- > 0) throw new Error("outbox is locked"); stored.push(e); } });
  try {
    expect((await r.post(mention)).status).toBe(500); // intake failed: Slack must retry
    expect(stored).toHaveLength(0);
    expect(r.captured).toHaveLength(0);
    expect((await r.post(mention, { headers: { "x-slack-retry-num": "1" } })).status).toBe(200);
    expect(stored).toHaveLength(1);
    expect(r.captured).toEqual([{ type: "events_api", body: JSON.parse(mention) }]);
    // Slack sending it again after the ack (a late retry) is acked and never delivered twice.
    expect((await r.post(mention, { headers: { "x-slack-retry-num": "2" } })).status).toBe(200);
    expect(stored).toHaveLength(1);
  } finally { r.close(); }
});

it("a bad signature, a stale timestamp, a foreign app or an oversize body is refused before anything is read", async () => {
  const r = await receiver({ accept: async (b) => b.api_app_id === "A1" });
  const old = Math.floor(Date.now() / 1000) - 600;
  try {
    expect((await r.post(mention, { signature: sign(mention, Math.floor(Date.now() / 1000), "another-secret") })).status).toBe(401);
    expect((await r.post(mention, { ts: old, signature: sign(mention, old) })).status).toBe(401);
    // Slack's own URL check is behind the signature too.
    const check = JSON.stringify({ type: "url_verification", challenge: "c-123" });
    expect((await r.post(check, { signature: "v0=00" })).status).toBe(401);
    expect(await (await r.post(check)).text()).toBe("c-123");
    expect((await r.post(mention.replace("A1", "A9"))).status).toBe(403);
    expect((await r.post("x".repeat(1_100_000))).status).toBe(413);
    expect(r.delivered).toHaveLength(0);
    expect((await r.post(mention)).status).toBe(200);
    expect(r.delivered).toHaveLength(1);
  } finally { r.close(); }
});

it("the slash command and interactivity arrive on the same URL as forms", async () => {
  const r = await receiver();
  try {
    const command = new URLSearchParams({ command: "/aiden", text: "channels", user_id: "U1", response_url: "http://127.0.0.1:9/never" }).toString();
    expect((await r.post(command, { type: "application/x-www-form-urlencoded" })).status).toBe(200);
    const interactive = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions" }) }).toString();
    expect((await r.post(interactive, { type: "application/x-www-form-urlencoded" })).status).toBe(200);
  } finally { r.close(); }
});

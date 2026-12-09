import { afterEach, expect, test } from "bun:test";
import { z } from "@aidenhq/core-sdk";
import { bot, envFor, forgetBot, pushFor, type Host } from "../src/live.ts";

// The worker's own host calls, against a scripted host: the bot is optional, and the owner's command DM is learned when
// they pair, never opened from a read.
afterEach(forgetBot);

const Manifest = z.object({
  settings: z.record(z.string(), z.object({ default: z.unknown(), values: z.array(z.string()).optional(), doc: z.string().optional() })),
  setup_flows: z.array(z.object({ id: z.string(), steps: z.array(z.object({ id: z.string() })) })),
});

const reply = (v: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(v) });
function host(o: { fetch?: Host["http"]["fetch"]; paired?: boolean } = {}) {
  const sql: { sql: string; params: unknown[] }[] = [];
  const calls: string[] = [];
  const hostCalls: [string, unknown][] = [];
  const ctx: Host = {
    http: { fetch: o.fetch ?? (async (r) => (calls.push(r.url), reply({ ok: true, team_id: "T1" }))) },
    db: {
      async query(text, params = []) {
        sql.push({ sql: text, params });
        return text.startsWith("select channel") ? { rows: [{ channel: "D7" }], rowCount: 1 } : { rows: [], rowCount: 0 };
      },
    },
    async host(fn, args) {
      hostCalls.push([fn, args]);
      return fn === "pairing.redeem" ? { paired: o.paired ?? true } : { identity: "UOWNER" };
    },
  };
  return { ctx, sql, calls, hostCalls };
}

test("no bot installed is no bot; a real API failure is still a failure", async () => {
  const unset = host({ fetch: async () => Promise.reject(new Error("secret slack_live_bot_token is not set")) });
  expect(await bot(unset.ctx)).toBeUndefined();
  forgetBot();
  expect(await bot(host({ fetch: async () => reply({ ok: false, error: "invalid_auth" }) }).ctx)).toBeUndefined();
  forgetBot();
  // Slack's own trouble says nothing of the installation: it is not "no bot" (which would call every payload foreign).
  await expect(bot(host({ fetch: async () => reply({ ok: false, error: "internal_error" }) }).ctx)).rejects.toThrow("internal_error");
  forgetBot();
  await expect(bot(host({ fetch: async () => Promise.reject(new Error("network down")) }).ctx)).rejects.toThrow("network down");
  forgetBot();
  expect(await bot(host().ctx)).toBe("T1");
});

test("a missing bot is not remembered: the owner may install it at any moment", async () => {
  let installed = false;
  const ctx = host({ fetch: async () => (installed ? reply({ ok: true, team_id: "T1" }) : Promise.reject(new Error("secret slack_live_bot_token is not set"))) }).ctx;
  expect(await bot(ctx)).toBeUndefined();
  installed = true;
  expect(await bot(ctx)).toBe("T1");
});

test("the owner's command DM is read from storage without calling Slack, and a pairing code is held, not redeemed", async () => {
  const h = host();
  expect(await pushFor(h.ctx).owner()).toEqual({ user: "UOWNER", channel: "D7" });
  // Only the bot's own identity is asked; no conversation is opened.
  expect(h.calls.every((u) => u.includes("auth.test"))).toBe(true);
  // The code is kept for the subscriber that redeems it after the kernel took the delivery.
  const held = host({ paired: true });
  await pushFor(held.ctx).hold({ key: "D7:1.1", code: "the-code", user: "UNEW", channel: "D7" });
  expect(held.sql.map((q) => q.params)).toEqual([[], ["D7:1.1", "the-code", "UNEW", "D7"]]);
});

test("a team maps to the account that signed in to it", async () => {
  const h = host();
  expect(await pushFor(h.ctx).account("T1")).toBeUndefined();
  // The Socket Mode holder is asked first, then the newest account of the team.
  expect(h.sql.map((q) => q.params)).toEqual([["T1"], ["T1"]]);
});

test("live events default to Socket Mode, which needs no public address; the Events API is the other choice", async () => {
  const manifest = Manifest.parse(Bun.YAML.parse(await Bun.file(new URL("../manifest.yaml", import.meta.url).pathname).text()));
  const setting = manifest.settings.slack_events;
  expect(setting?.default).toBe("socket");
  expect(setting?.values).toEqual(["socket", "http"]);
  expect(setting?.doc).toContain("no public address");
  const steps = (id: string) => manifest.setup_flows.find((f) => f.id === id)?.steps.map((x) => x.id);
  expect(steps("slack-bot")).toEqual(["app", "slack_live_bot_token", "slack_live_app_token", "pair"]);
  expect(steps("slack-bot-http")).toEqual(["app", "slack_signing_secret", "slack_live_bot_token", "events", "pair"]);
});

test("a reconcile asks Slack again, so a sign-in moved to another workspace changes the account's team", async () => {
  let team = "T1";
  const h = host({ fetch: async () => reply({ ok: true, team_id: team, url: "https://acme.slack.com/", user_id: "UME" }) });
  const env = envFor(h.ctx, "default");
  expect((await env.identity()).team).toBe("T1");
  team = "T2";
  // Between reconciles the identity is remembered; a reconcile (scopes) refreshes it and records the mapping.
  expect((await env.identity()).team).toBe("T1");
  expect((await env.identity(true)).team).toBe("T2");
  expect(h.sql.map((q) => q.params)).toEqual([["default", "T1", "UME"], ["default", "T2", "UME"]]);
  // Each learned workspace reports its web address and id, for the board to open its links in the Slack app.
  expect(h.hostCalls).toEqual([["account.identify", { hosts: { "acme.slack.com": "T1" } }], ["account.identify", { hosts: { "acme.slack.com": "T2" } }]]);
});

test("an Enterprise Grid organization or any other workspace address is reported as Slack gives it", async () => {
  const run = async (account: string, me: Record<string, unknown>) => {
    const h = host({ fetch: async () => reply({ ok: true, user_id: "UME", ...me }) });
    const id = await envFor(h.ctx, account).identity(true);
    return { id, hosts: h.hostCalls };
  };
  // An organization-wide install: the organization's address, and the board's link id is the organization's E-id.
  const org = await run("grid-org", { url: "https://acme.enterprise.slack.com/", team_id: "T0HOME1", enterprise_id: "E0ORG1", is_enterprise_install: true });
  expect(org.id).toEqual({ team: "T0HOME1", domain: "acme.enterprise.slack.com", user: "UME" });
  expect(org.hosts).toEqual([["account.identify", { hosts: { "acme.enterprise.slack.com": "E0ORG1" } }]]);
  // A workspace of that organization keeps its own address and team id.
  const ws = await run("grid-ws", { url: "https://acme.slack.com/", team_id: "T0WS1", enterprise_id: "E0ORG1", is_enterprise_install: false });
  expect(ws.hosts).toEqual([["account.identify", { hosts: { "acme.slack.com": "T0WS1" } }]]);
  // Not a slack.com subdomain: still the host Slack reported (the code never assumes one).
  const custom = await run("custom", { url: "https://acme.chat.example.org/", team_id: "T0CUS1" });
  expect(custom.id.domain).toBe("acme.chat.example.org");
  await expect(run("plain", { url: "http://acme.slack.com/", team_id: "T1" })).rejects.toThrow("no known address");
});

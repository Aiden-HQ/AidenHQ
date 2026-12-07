import { afterEach, expect, test } from "bun:test";
import { z } from "@aidenhq/core-sdk";
import { bot, forgetBot, pushFor, type Host } from "../src/worker.ts";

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
  const ctx: Host = {
    http: { fetch: o.fetch ?? (async (r) => (calls.push(r.url), reply({ ok: true, team_id: "T1" }))) },
    db: {
      async query(text, params = []) {
        sql.push({ sql: text, params });
        return text.startsWith("select channel") ? { rows: [{ channel: "D7" }], rowCount: 1 } : { rows: [], rowCount: 0 };
      },
    },
    async host(fn) {
      return fn === "pairing.redeem" ? { paired: o.paired ?? true } : { identity: "UOWNER" };
    },
  };
  return { ctx, sql, calls };
}

test("no bot installed is no bot; a real API failure is still a failure", async () => {
  const unset = host({ fetch: async () => Promise.reject(new Error("secret slack_live_bot_token is not set")) });
  expect(await bot(unset.ctx)).toBeUndefined();
  forgetBot();
  expect(await bot(host({ fetch: async () => reply({ ok: false, error: "invalid_auth" }) }).ctx)).toBeUndefined();
  forgetBot();
  await expect(bot(host({ fetch: async () => Promise.reject(new Error("network down")) }).ctx)).rejects.toThrow("network down");
  forgetBot();
  expect(await bot(host().ctx)).toBe("T1");
});

test("the owner's command DM is the one they paired in, read from storage without calling Slack", async () => {
  const h = host();
  await pushFor(h.ctx).redeem("code", "UOWNER", "D7");
  expect(h.sql[0]?.params).toEqual(["UOWNER", "D7"]);
  expect(await pushFor(h.ctx).owner()).toEqual({ user: "UOWNER", channel: "D7" });
  expect(h.calls).toEqual([]);
  // A refused code pairs no one and records no DM.
  const refused = host({ paired: false });
  await pushFor(refused.ctx).redeem("code", "UNEW", "D8");
  expect(refused.sql).toEqual([]);
});

test("a team maps to the account that signed in to it", async () => {
  const h = host();
  expect(await pushFor(h.ctx).account("T1")).toBeUndefined();
  expect(h.sql[0]?.params).toEqual(["T1"]);
});

test("the events setting says what live events need and offers only what works", async () => {
  const manifest = Manifest.parse(Bun.YAML.parse(await Bun.file(new URL("../manifest.yaml", import.meta.url).pathname).text()));
  const setting = manifest.settings.slack_events;
  expect(setting?.default).toBe("http");
  expect(setting?.values).toEqual(["http"]);
  expect(setting?.doc).toContain("public address");
  expect(setting?.doc).toContain("Socket Mode");
  expect(manifest.setup_flows.find((f) => f.id === "slack-bot")?.steps.map((x) => x.id)).toEqual(["slack_live_bot_token", "slack_signing_secret", "pair"]);
});

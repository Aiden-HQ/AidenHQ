import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { netPolicy } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// The real channel-telegram module against a fake Bot API: its `send_notice` (the notice queue's transport) goes to the
// owner's paired chat only, with the bot token the kernel fills into the path at send time. Synthetic data only.

const SRC = new URL("../../modules/channel-telegram/", import.meta.url).pathname;
const TOKEN = "123456:test-token-not-real";
let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeHttp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = vendor = undefined;
}, 30_000);

test("a notice goes to the paired chat, as plain text with its questions numbered; with no chat paired nothing is sent", async () => {
  const v = (vendor = await fakeHttp());
  const root = mkdtempSync(join(tmpdir(), "ahq-tgbot-"));
  cpSync(SRC, join(root, "channel-telegram"), { recursive: true });
  const manifest = join(root, "channel-telegram", "manifest.yaml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("base: https://api.telegram.org", `base: "${v.url}"`));
  const w = (h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }) }));
  // The kernel's code pairing (its own lane) answers `pairing.owner`; until it lands, the paired chat is set here.
  let identity: string | null = null;
  w.host.registerHostFn("pairing.owner", z.strictObject({ connection: z.string() }), async () => ({ identity }), (m) => m.name === "channel-telegram");
  await w.host.credentials.put("telegram_bot", "default", { access_token: TOKEN });
  await w.host.refresh();
  const loaded = await w.q("select state, why from core.modules where name = 'channel-telegram'");
  expect(loaded[0]).toMatchObject({ state: "loaded" });
  const agent = await w.agent("notifier");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'telegram_bot', 'send_notice')", [w.ws, agent]);
  const notice = async (args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool("send_notice", { connection: "telegram_bot", tool: "send_notice", args })), {}));
    await w.task(agent);
    return until("send_notice to answer", async () => result, 20_000);
  };

  const first = await notice({ kind: "info", text: "Build finished" });
  expect(first).not.toMatchObject({ kind: "ok" });
  expect(v.seen).toHaveLength(0);

  identity = "4242";
  v.state.answer = () => ({ status: 200, body: { ok: true, result: { message_id: 7 } } });
  expect(await notice({ kind: "alert", text: "The deploy is stuck", questions: ["Retry it?", "Roll back?"] })).toMatchObject({ kind: "ok" });
  const [sent] = v.seen;
  expect(sent?.method).toBe("POST");
  expect(sent?.path).toBe(`/bot${TOKEN}/sendMessage`);
  expect(JSON.parse(sent?.body.toString("utf8") ?? "null")).toEqual({ chat_id: "4242", text: "🚨 Needs you now\nThe deploy is stuck\n1. Retry it?\n2. Roll back?", disable_web_page_preview: true });
}, 60_000);

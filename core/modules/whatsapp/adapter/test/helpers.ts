// Shared fixtures: a store in a temp dir, the real events and aliases over it, a scripted in-process wa client, and an MCP client wired to a server.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { createEvents } from "../src/events.js";
import { aliases, exclusions, type Me } from "../src/filter.js";
import { openStore, type Store } from "../src/store.js";
import { openWa, type WaCall, type WaClient, type WaEvent } from "../src/wa.js";

export const ME: Me = { jid: "111@s.whatsapp.net", lid: "222@lid", phone: "111", push_name: "Owner" };
export const NOW_MS = 1_800_000_000_000;
export const NOW_S = NOW_MS / 1000;
export const log = { info() {}, warn() {}, error() {} };
export const tmp = (name: string) => join(mkdtempSync(join(tmpdir(), "wa-adapter-")), name);

/** An MCP client wired to `server` in process. */
export async function connect(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

/** A scripted in-process client: records every call, answers from `answers`, and can emit events. */
export function scriptedWa(answers: Partial<Record<WaCall, (args: Record<string, unknown>) => unknown>> = {}) {
  const calls: { call: string; args: Record<string, unknown> }[] = [];
  let handler: (e: WaEvent) => Promise<void> | void = () => undefined;
  const client: WaClient = {
    async call<T>(call: WaCall, args: Record<string, unknown> = {}) {
      calls.push({ call, args });
      const a = answers[call];
      return (a ? await a(args) : {}) as T; // as: a scripted answer is whatever the test set
    },
    onEvent: (fn) => void (handler = fn),
    close: async () => undefined,
  };
  return { client, calls, emit: (e: WaEvent) => handler(e) };
}

/** The store, aliases and events wired in process, with a scripted wa. */
export function setup(o: { exclude?: string[]; store?: Store; answers?: Parameters<typeof scriptedWa>[0] } = {}) {
  const store = o.store ?? openStore(tmp("wa.sqlite"));
  const names = aliases(store);
  const wa = scriptedWa(o.answers);
  const excluded = exclusions(o.exclude ?? [], names.canon);
  const feed = updateFeed(store.db);
  const agentSends = new Set<string>();
  const handle = createEvents({ store, feed, agentSends, aliases: names, excluded, me: () => ME, wa: () => wa.client, now: () => NOW_MS, log });
  return { store, names, wa, excluded, handle, feed, agentSends };
}

type MsgOpts = { id: string; sender?: string; from_me?: boolean; text?: string | null; ts?: number; quoted_id?: string; sender_alt?: string; chat_alt?: string; media_kind?: string };
export const message = (chat: string, o: MsgOpts): WaEvent => ({
  event: "message",
  data: { chat, id: o.id, sender: o.sender ?? chat, from_me: o.from_me ?? false, ts: o.ts ?? NOW_S - 60, text: o.text ?? `message ${o.id}`, ...(o.quoted_id ? { quoted_id: o.quoted_id } : {}), ...(o.sender_alt ? { sender_alt: o.sender_alt } : {}), ...(o.chat_alt ? { chat_alt: o.chat_alt } : {}), ...(o.media_kind ? { media_kind: o.media_kind } : {}) },
});
export const stored = (store: Store, chat: string) => (store.db.prepare(`SELECT COUNT(*) AS n FROM message WHERE chat = ?`).get(chat) as { n: number }).n; // as: a count row

/** The real openWa over test/fake-wa.ts: the events are sent one by one, each waiting for its ack. Returns the child's log. */
export function runFake(events: unknown[], handler: (e: WaEvent) => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "wa-fake-"));
  const logFile = join(dir, "fake.log");
  const prev = { ...process.env };
  process.env.FAKE_EVENTS = JSON.stringify(events);
  process.env.FAKE_LOG = logFile;
  let fatal: string | undefined;
  const wa = openWa({ bin: process.execPath, args: [join(import.meta.dirname, "fake-wa.ts")], dataDir: dir, onFatal: (why) => void (fatal = why) });
  process.env = prev;
  wa.onEvent(async (e) => void (await handler(e)));
  const lines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { ack?: number }) : []); // as: the fake writes these lines
  return { wa, lines, fatal: () => fatal };
}
export const until = async (ok: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
};

// Shared fixtures: a store in a temp dir, a fake kernel, a scripted in-process WaClient, and the real openWa over test/fake-wa.ts.
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannel } from "../src/channel.js";
import { aliases, exclusions, type Me } from "../src/filter.js";
import { createIngest } from "../src/ingest.js";
import type { Kernel, SourceEvent } from "../src/kernel.js";
import { openStore, type Store } from "../src/store.js";
import { openWa, type WaCall, type WaClient, type WaEvent } from "../src/wa.js";

export const ME: Me = { jid: "111@s.whatsapp.net", lid: "222@lid", phone: "111", push_name: "Owner" };
export const NOW_MS = 1_800_000_000_000;
export const NOW_S = NOW_MS / 1000;
export const log = { info() {}, warn() {}, error() {} };
export const tmpDir = () => mkdtempSync(join(tmpdir(), "wa-live-"));

/** A scripted in-process client: records every call, answers from `answers`, and can emit events. */
function scriptedWa(answers: Partial<Record<WaCall, (args: any) => any>> = {}) {
  const calls: { call: string; args: any }[] = [];
  let handler: (e: WaEvent) => Promise<void> | void = () => undefined;
  const client: WaClient = {
    async call(call, args = {}) {
      calls.push({ call, args });
      const a = answers[call];
      return (a ? await a(args) : {}) as never;
    },
    onEvent: (fn) => void (handler = fn),
    close: async () => undefined,
  };
  return { client, calls, emit: (e: WaEvent) => handler(e) };
}

export function fakeKernel() {
  const events: SourceEvent[] = [];
  const scopes: string[][] = [];
  const owner: { text: string; task?: string }[] = [];
  const decided: string[] = [];
  const cards = new Map<string, any>();
  const kernel: Kernel = {
    events: {
      post: async ({ events: batch }) => ({ status: 200, json: { results: batch.map((e) => (events.some((x) => x.id === e.id) ? { id: e.id, duplicate: true } : (events.push(e as unknown as SourceEvent), { id: e.id, seq: events.length }))) } }),
      scope: async (r) => (scopes.push(r as string[]), true),
    },
    notify: async () => undefined,
    need: async () => undefined,
    card: async (id) => cards.get(id) ?? null,
    decide: async ({ token }) => (decided.push(token), { ok: true, id: "c1", identifier: "WOR-1", sentence: "Do the thing.", state: "approved" }),
    claimAnswer: async () => "ok",
    releaseAnswer: async () => undefined,
    ownerMessage: async (m) => (owner.push({ text: m.text, ...(m.task ? { task: m.task } : {}) }), undefined),
  };
  return { kernel, events, scopes, owner, decided, cards };
}

/** The whole service wired in process: store, aliases, ingest, channel, a scripted wa and a fake kernel. */
export function setup(o: { exclude?: string[]; clock?: { t: number }; answers?: Parameters<typeof scriptedWa>[0]; store?: Store; kernel?: Kernel } = {}) {
  const store = o.store ?? openStore(join(tmpDir(), "wa.sqlite"));
  const names = aliases(store);
  const wa = scriptedWa(o.answers);
  const k = fakeKernel();
  if (o.kernel) k.kernel = o.kernel;
  const clock = o.clock ?? { t: NOW_MS };
  const me = () => ME;
  const channel = createChannel({ store, kernel: k.kernel, wa: () => wa.client, aliases: names, me, log });
  const settings = { exclude: exclusions(o.exclude ?? [], names.canon), backfillDays: 30 };
  const ingest = createIngest({ wa: () => wa.client, store, aliases: names, me, settings, inbound: (m, aiden) => channel.inbound(m, aiden), log, now: () => clock.t });
  const drain = () => ingest.drain({ warehouse: undefined, kernel: k.kernel, owner: (p) => channel.deliver(p) });
  return { store, names, wa, ...k, channel, ingest, settings, clock, drain };
}

let n = 0;
export const message = (chat: string, o: Partial<Record<string, any>> = {}) => ({
  event: "message",
  data: { chat, id: `M${++n}`, sender: chat, from_me: false, ts: NOW_S - 60, text: "hello", quoted_id: null, mentions: [], media_kind: null, ...o },
});

/** The real openWa over test/fake-wa.ts: the events are sent one by one, each waiting for its ack. Returns the child's log. */
export function runFake(events: unknown[], handler: (e: WaEvent) => Promise<unknown>, opts: { fail?: string } = {}) {
  const dir = tmpDir();
  const logFile = join(dir, "fake.log");
  const prev = { ...process.env };
  process.env.FAKE_EVENTS = JSON.stringify(events);
  process.env.FAKE_LOG = logFile;
  if (opts.fail) process.env.FAKE_FAIL = opts.fail;
  let fatal: string | undefined;
  const wa = openWa({ bin: process.execPath, args: [join(import.meta.dirname, "fake-wa.ts")], dataDir: dir, onFatal: (why) => void (fatal = why) });
  process.env = prev;
  wa.onEvent(async (e) => void (await handler(e)));
  const lines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { wa, lines, fatal: () => fatal };
}
export const until = async (ok: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
};

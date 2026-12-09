// Slack's cutover import (phase 8 Task 7): the legacy slack-live store. Channel bindings (`bind:`) and channel notes (`mem:`)
// carry into `bindings` and `channel_memory`, and the DM the owner paired in into `owner_dm` (the pairing itself is the core's own
// step); what the old process still owed the kernel's log (an unsent outbox row, a `replay:` not attested yet) is owed once per
// event id; everything else is listed with why. A re-run writes nothing new and returns the same result.
import { legacyImport, legacyTime, tally, z, type LegacyResult } from "@aidenhq/core-sdk";

export const SLACK_DB = "data/modules/slack/slack-live/slack-live.sqlite";

const Event = z.object({ id: z.string().min(1) });
const Binding = z.object({ agent: z.string() });
const Memory = z.object({ note: z.string(), revision: z.number().int().nonnegative(), updated_at: z.number() });
const CHANNEL = /^[CG][A-Z0-9]{6,}$/;

// kv prefixes the old process kept that do not carry, and why.
const KV_DROPPED: Record<string, string> = {
  "bindtok:": "one-time channel-binding links, short-lived",
  "inst:": "the legacy app-install records; agents' Slack apps are set up again through the new connections",
  "app:": "the legacy app-install records; agents' Slack apps are set up again through the new connections",
  "summon_pending:": "in-flight summons of the old process; the new router files summons from the event log",
  "summon_reply:": "reply marks of the old process's summons; the new router keeps its own",
  "reach_seen:": "delivery dedupe marks of the old process",
};
const OTHER: [string, string] = ["other", "event-seen and socket marks of the old process"];

const DROPPED_TABLES: Record<string, string> = {
  events: "the pre-split inbound queue; the kernel's log, which the cutover carries, holds what was forwarded",
  notify_sent: "pre-split owner-notice dedupe; core notify keeps its own",
  thread: "pre-split owner-chat thread map; the chat is the core's tasks now",
  urgent_dms: "pre-split urgent DM dedupe; core notify keeps its own",
  pair_codes: "short-lived pairing codes; the Board mints new ones",
  pair_wrong: "wrong-code attempts, a rate limit window only",
  pair_events: "pairing DM dedupe marks",
};

export default legacyImport("slack", async (run) => {
  const src = run.store(SLACK_DB);
  if (!src) return { counts: {} };
  const t = tally();
  const dropped: NonNullable<LegacyResult["dropped"]> = [];
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  const owe = (legacyRef: string, id: string, state: string) => {
    if (!obligations.some((o) => o.key === `outbox:${id}`)) obligations.push({ legacyRef, key: `outbox:${id}`, state, file: SLACK_DB });
  };
  if (src.has("outbox")) {
    // Kernel-log events the old process had not posted (dead = 0), each owed once by its event id.
    for (const r of src.rows("select seq, payload from outbox where target = 'kernel' and dead = 0 order by seq")) owe(String(r.seq), Event.parse(JSON.parse(String(r.payload))).id, "outbox");
    const [n] = src.rows("select count(*) as n from outbox where not (target = 'kernel' and dead = 0)");
    if (Number(n?.n)) dropped.push({ table: "outbox", why: `${Number(n?.n)} rows: given up by legacy itself (dead) or not for the kernel's log` });
  }
  // The owner's command DM: owner notices go there.
  const [paired] = src.has("pair_owner") ? src.rows("select user_id, channel from pair_owner where id = 1") : [];
  if (paired?.user_id && paired.channel) {
    t.read("owner_dm", 1);
    await run.db.query("insert into owner_dm (owner, channel) values ($1, $2) on conflict (owner) do nothing", [String(paired.user_id), String(paired.channel)]);
    t.carried("owner_dm");
  }
  const bound = new Map<string, string>();
  const notes: { channel: string; m: z.infer<typeof Memory> }[] = [];
  // Per kv prefix (the report keeps one reason per table name): how many rows, and why.
  const kvDropped = new Map<string, { n: number; why: string }>();
  const drop = ([name, why]: [string, string]) => kvDropped.set(name, { n: (kvDropped.get(name)?.n ?? 0) + 1, why });
  for (const { k, v } of src.has("kv") ? src.rows("select k, v from kv order by k") : []) {
    const key = String(k);
    if (key.startsWith("replay:")) {
      // An event not attested yet: owed like the outbox, under the same key, so one event is owed once.
      owe(key, Event.parse(z.object({ e: Event }).parse(JSON.parse(String(v))).e).id, "kv.replay");
      continue;
    }
    if (key.startsWith("bind:")) {
      const channel = key.slice("bind:".length);
      const agent = run.idmap.keys[Binding.parse(JSON.parse(String(v))).agent];
      t.read("bindings", 1);
      if (CHANNEL.test(channel) && agent) bound.set(channel, agent);
      else {
        drop(["bind", "a binding to a channel or agent the new core does not have"]);
        t.skipped("bindings", "a channel or agent the new core does not have");
      }
      continue;
    }
    if (key.startsWith("mem:")) {
      t.read("channel_memory", 1);
      notes.push({ channel: key.slice("mem:".length), m: Memory.parse(JSON.parse(String(v))) });
      continue;
    }
    const prefix = Object.keys(KV_DROPPED).find((p) => key.startsWith(p));
    drop(prefix ? [prefix.slice(0, -1), KV_DROPPED[prefix] ?? ""] : OTHER);
  }
  for (const [channel, agent] of bound) {
    await run.db.query("insert into bindings (channel, agent) values ($1, $2) on conflict (channel) do nothing", [channel, agent]);
    t.carried("bindings");
  }
  // A note lives only beside its binding (legacy cleared it on unbind); an empty one is no note.
  for (const { channel, m } of notes) {
    if (!bound.has(channel) || !m.note) {
      drop(["mem", "a note on a channel no longer bound"]);
      t.skipped("channel_memory", m.note ? "its channel is no longer bound" : "empty");
      continue;
    }
    await run.db.query("insert into channel_memory (channel, note, revision, updated_at, task) values ($1, $2, $3, $4, null) on conflict (channel) do nothing", [channel, m.note, Math.max(1, m.revision), legacyTime(m.updated_at) ?? new Date().toISOString()]);
    t.carried("channel_memory");
  }
  for (const [name, d] of kvDropped) dropped.push({ table: `kv.${name}`, why: `${d.n} rows: ${d.why}` });
  for (const [table, why] of Object.entries(DROPPED_TABLES)) {
    const [n] = src.has(table) ? src.rows(`select count(*) as n from "${table}"`) : [];
    if (Number(n?.n)) dropped.push({ table, why: `${Number(n?.n)} rows: ${why}` });
  }
  return { counts: t.counts, dropped, obligations };
});

import { z } from "zod";
import { listed } from "./idmap.ts";
import { withSqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// The owner's channel pairings (plan "Legacy store mapping", board auth row): a Telegram bot chat and a Slack user that
// legacy paired with the owner become `core.connection_owners`, so the owner keeps talking to the new core without pairing
// again. A module cannot write that table (only a live pairing code does), so the core step carries them.

const TELEGRAM = "data/modules/channel-telegram/telegram/telegram.sqlite";
const SLACK = "data/modules/slack/slack-live/slack-live.sqlite";
const Chat = z.object({ k: z.string(), v: z.string().nullable() });
const Slack = z.object({ user_id: z.string().min(1), paired_at: z.number().nullable() });

export async function importPairings(ctx: StepCtx): Promise<Counts> {
  const found: { connection: string; identity: string; at: Date }[] = [];
  await withSqlite(ctx.src.root, [TELEGRAM, SLACK], async (dbs) => {
    const tg = new Map(dbs.get(TELEGRAM)?.rows(Chat, "select k, v from kv where k in ('owner_chat', 'paired_at')").map((r) => [r.k, r.v]) ?? []);
    const chat = tg.get("owner_chat");
    if (chat) found.push({ connection: "telegram_bot", identity: chat, at: new Date(tg.get("paired_at") ?? ctx.now()) });
    const slack = dbs.get(SLACK)?.rows(Slack, "select user_id, paired_at from pair_owner where id = 1")[0];
    if (slack) found.push({ connection: "slack", identity: slack.user_id, at: slack.paired_at ? new Date(slack.paired_at) : ctx.now() });
  });
  await ctx.owner.tx(async (tx) => {
    for (const p of found)
      await tx.query(
        `insert into core.connection_owners (workspace_id, connection, identity, paired_at) values ($1, $2, $3, $4)
         on conflict (workspace_id, connection) do update set identity = excluded.identity, paired_at = excluded.paired_at`,
        [ctx.ws, p.connection, p.identity, p.at],
      );
    for (const p of found) await listed(tx, ctx.ws, ctx.stage, { kind: "pairing", ref: p.connection, why: "carried as the owner's identity on the connection" });
  });
  return { legacy: found.length, imported: found.length, dropped: {} };
}

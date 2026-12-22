import type { HostApi } from "@aidenhq/core-sdk";
import { callNow, z } from "@aidenhq/core-sdk";
import { pageRows, parse } from "./util.ts";

// Which conversations are waiting on the owner: matching, done here so the model only judges what matters. Every chat source
// describes its messages in one view, `src_<source>.chat_messages` (docs/design/sources.md), so this names no source.

const VIEW = "chat_messages";
const PAGE_CHARS = 14_000;
const Args = z.strictObject({ days: z.number().int().min(1).max(90).optional(), limit: z.number().int().min(1).max(30).optional() });

// A tie answers nothing (some apps keep whole seconds). An owner's message or reaction answers what came before it: anything in a direct conversation; in a group, the same
// thread (the main line counts as one) or a thread under the message. A thread the owner wrote in, however long ago, is theirs.
const sql = (view: string) => `
WITH recent AS MATERIALIZED (SELECT * FROM ${view} WHERE sent_at > $1::timestamptz),
mine AS (SELECT conversation, COALESCE(thread, '') AS thread, sent_at FROM recent WHERE from_owner OR owner_reacted),
in_conversation AS (SELECT conversation, max(sent_at) AS at FROM mine GROUP BY 1),
in_thread AS (SELECT conversation, thread, max(sent_at) AS at FROM mine GROUP BY 1, 2),
open AS MATERIALIZED (
  SELECT m.* FROM recent m
  LEFT JOIN in_conversation c ON m.kind = 'direct' AND c.conversation = m.conversation
  LEFT JOIN in_thread t ON m.kind <> 'direct' AND t.conversation = m.conversation AND t.thread = COALESCE(m.thread, '')
  LEFT JOIN in_thread under ON m.kind <> 'direct' AND under.conversation = m.conversation AND under.thread = m.id
  WHERE NOT m.from_owner AND NOT m.ignore AND NOT m.owner_reacted AND m.sent_at >= GREATEST(COALESCE(c.at, t.at, '-infinity'), COALESCE(under.at, '-infinity'))
),
asked AS (SELECT DISTINCT conversation, thread FROM open WHERE kind <> 'direct' AND NOT to_owner AND thread IS NOT NULL),
-- One pass over every reply of the owner's, rather than a lookup per asked thread (which a large history turns into seconds).
theirs AS MATERIALIZED (SELECT DISTINCT conversation, thread FROM ${view} WHERE from_owner AND thread IS NOT NULL),
joined AS (
  SELECT a.conversation, a.thread FROM asked a JOIN theirs o ON o.conversation = a.conversation AND o.thread = a.thread
  UNION
  SELECT a.conversation, a.thread FROM asked a JOIN ${view} o ON o.conversation = a.conversation AND o.id = a.thread WHERE o.from_owner
)
SELECT m.conversation, max(m.name) AS name,
  CASE WHEN m.kind = 'direct' THEN 'direct' WHEN bool_or(m.to_owner) THEN 'mention' ELSE 'thread' END AS kind,
  min(m.sent_at) AS since, max(m.sent_at) AS latest, count(*)::int AS messages,
  (array_agg(m.url ORDER BY m.sent_at))[1] AS link,
  (array_agg(COALESCE(m.sender || ': ', '') || left(m.text, 160) ORDER BY m.sent_at DESC))[1:3] AS excerpt
FROM open m
LEFT JOIN joined j ON j.conversation = m.conversation AND j.thread = m.thread
WHERE m.kind = 'direct' OR m.to_owner OR j.thread IS NOT NULL
GROUP BY m.conversation, m.kind, CASE WHEN m.kind = 'direct' THEN '' ELSE COALESCE(m.thread, '') END
ORDER BY (m.kind = 'direct' OR bool_or(m.to_owner)) DESC, max(m.sent_at) DESC
LIMIT $2`;

const Entry = z.object({
  name: z.string().nullable(),
  kind: z.enum(["direct", "mention", "thread"]),
  since: z.coerce.date(),
  latest: z.coerce.date(),
  messages: z.number(),
  link: z.string().nullable(),
  excerpt: z.array(z.string().nullable()),
});
const Read = z.object({ rows: z.array(z.record(z.string(), z.unknown())) });

export async function waitingReplies(input: unknown, ctx: HostApi): Promise<unknown> {
  const { days = 14, limit = 20 } = parse(Args, input, "waiting_replies");
  const read = async (text: string, params: unknown[] = []) => Read.parse(await ctx.host("warehouse.read", { sql: text, params })).rows;
  const since = new Date(callNow().getTime() - days * 86_400_000).toISOString();
  const sources = z.array(z.object({ schema: z.string().regex(/^src_[a-z0-9_]+$/) })).parse(await read("SELECT table_schema AS schema FROM information_schema.views WHERE table_name = $1 AND starts_with(table_schema, 'src_') ORDER BY 1", [VIEW]));
  const checked: string[] = [];
  const failed: string[] = [];
  const shorter: Record<string, string> = {};
  const found: (z.infer<typeof Entry> & { source: string })[] = [];
  for (const { schema } of sources) {
    const source = schema.slice("src_".length);
    const view = `"${schema}".${VIEW}`;
    try {
      // A source nobody connected holds no messages: it was not checked, and the answer must not read as "nothing waiting".
      if (!(await read(`SELECT 1 AS held FROM ${view} LIMIT 1`)).length) continue;
      let from: string | undefined;
      // A first sync may hold less than the period asked: nothing found before its oldest message is not "nothing waiting".
      if (!(await read(`SELECT 1 AS held FROM ${view} WHERE sent_at <= $1::timestamptz LIMIT 1`, [since])).length) {
        const [{ oldest } = { oldest: undefined }] = await read(`SELECT min(sent_at) AS oldest FROM ${view}`);
        from = z.coerce.date().parse(oldest).toISOString();
      }
      for (const row of await read(sql(view), [since, limit + 1])) found.push({ source, ...Entry.parse(row) });
      checked.push(source);
      if (from) shorter[source] = from;
    } catch (err) {
      // One source's broken view (a third-party module's) never hides the others: it is named as unread.
      console.error(`waiting_replies: ${source} could not be read`, err instanceof Error ? err.message : String(err));
      failed.push(source);
    }
  }
  found.sort((a, b) => Number(a.kind === "thread") - Number(b.kind === "thread") || b.latest.getTime() - a.latest.getTime());
  const unread = failed.length ? { could_not_read: failed } : {};
  if (!checked.length) return { waiting: [], checked, ...unread, note: failed.length ? "No chat source could be read." : "No chat messages are held yet: no chat source (Slack, Telegram, WhatsApp) is connected, or its first sync has not run. Say so; never report that nothing is waiting." };
  const entries = found.slice(0, limit).map(({ latest: _, since: from, link, excerpt, ...e }) => ({ ...e, since: from.toISOString(), excerpt: excerpt.reverse(), ...(link ? { link } : {}) }));
  // The page fits what the model reads of one tool result; what is cut is the least pressing.
  const { rows: waiting } = pageRows(entries, { max: PAGE_CHARS });
  return { days, checked, ...(Object.keys(shorter).length ? { held_only_from: shorter } : {}), ...unread, waiting, ...(found.length > waiting.length ? { more: `more conversations are waiting than the ${waiting.length} listed` } : {}) };
}

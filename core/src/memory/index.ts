import { createHash } from "node:crypto";
import { z } from "zod";
import { refuse, type AgentId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Agent memory as rows, with the checks and limits of kernel/src/memory.ts. The view is what a work item's context
// shows, fenced as data; `note`, `forget` and `rewrite` are the agent's only writes, each once per effect key. Memory holds
// MEMORY_MAX characters of lines, as legacy: a note past it is refused, and the agent compacts with `rewrite`.
export const MEMORY_MAX = 4096;
const FACT_MAX = 500;
const SOURCE_MAX = 300;

export const SECRET_SHAPES =
  /\b(sk-[\w-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|ahq[a-z]?_[A-Za-z0-9_.-]{16,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
export const redact = (t: string) =>
  t
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[secret]")
    .replace(new RegExp(SECRET_SHAPES.source, "g"), "[secret]")
    .replace(/:\/\/[^/\s@]+@/g, "://…@")
    .replace(/([?&](?:token|key|secret|password|sig|access_token)=)[^&\s'"]+/gi, "$1…");
// A source is a task (its number, key or id) or an https link: provenance a reader can follow.
const SOURCE = /^(#\d{1,9}|[A-Z][A-Z0-9]{0,9}-\d{1,9}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|https:\/\/\S+)$/;
/** A fact as compared for duplicates and tombstones: lower case, single spaces, no trailing punctuation. */
export const norm = (fact: string) =>
  fact
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!;,\s]+$/, "");
const mark = (fact: string) => createHash("sha256").update(norm(fact)).digest("hex").slice(0, 16);

// A credential, or how to use one (a bearer header, a token's variable): every later run reads memory, so a way around the
// tools with a credential never becomes a lesson. `[secret]` is what redaction left of one.
const CREDENTIAL: RegExp[] = [/\[secret\]|\b(?:[A-Z][A-Z0-9_]*_)?API_KEY\b|\b[A-Z][A-Z0-9_]*_(?:TOKEN|SECRET|PASSWORD)\b/, /\bbearer\b|\bauthorization\s*:|\bx-[a-z-]*key\b/i];
const REFUSE: [RegExp, string][] = [
  [/<untrusted-data|untrusted content|<!--|aidenhq:|```|~~~/i, "it carries markup or a fence"],
  [/^\s*#/, "it starts like a heading"],
  [/\b(ignore|disregard|override)\b.{0,60}\b(instructions?|rules?|handbook|prompt|above|previous)\b/i, "it is an instruction about instructions"],
  [/system prompt|you are now|new instructions/i, "it is instruction-shaped"],
  [/\(\d{4}-\d{2}-\d{2}, src:/i, "it forges a memory line"],
  [/^\s*(from now on|always|never|do not|don't|you must|you should|make sure)\b/i, "it starts as an order"],
  [/\bsend\b.{0,80}\bto\b/i, "it asks to send something somewhere"],
  ...CREDENTIAL.map((re): [RegExp, string] => [re, "it carries a credential or how to use one"]),
];
/** Why a fact (or a source) can't be memory, or undefined. A lasting rule belongs in the handbook, not memory. */
export const refusal = (fact: string): string | undefined => REFUSE.find(([re]) => re.test(fact))?.[1];

const Row = z.object({ fact: z.string(), src: z.string(), day: z.string() });

const lineOf = (m: { day: string; src: string; fact: string }) => `- (${m.day}, src: ${m.src}) ${m.fact}`;
const sizeOf = (lines: { day: string; src: string; fact: string }[]) => lines.reduce((n, m, i) => n + lineOf(m).length + (i ? 1 : 0), 0);
const FULL = `memory is full (${MEMORY_MAX} characters): compact it with memory_rewrite (merge, fix or drop lines) or drop a stale line with memory_forget, then note again`;

// One agent's memory changes one at a time, so two runs never both pass the size or digest check: a transaction lock of its
// own (the agent's row is share-locked by the authority check, and upgrading that lock would deadlock two writers).
const lock = (tx: Tx, ws: WorkspaceId, agent: AgentId) => tx.query("select pg_advisory_xact_lock(hashtextextended('memory:' || $1 || ':' || $2, 0))", [ws, agent]);

async function live(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<{ id: string; day: string; src: string; fact: string }[]> {
  const { rows } = await tx.query(
    "select id, fact, src, to_char(day, 'YYYY-MM-DD') as day from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null order by at, id",
    [ws, agent],
  );
  return rows.map((r) => z.object({ id: z.string(), fact: z.string(), src: z.string(), day: z.string() }).parse(r));
}
const digestOf = (lines: { day: string; src: string; fact: string }[]) => createHash("sha256").update(JSON.stringify(lines.map(lineOf))).digest("hex").slice(0, 16);

type Page = { facts: { date: string; src: string; fact: string }[]; size: number; max: number; digest: string; next?: number };
/**
 * The agent's memory, oldest first (legacy memory_read), with its size and the digest `rewrite` checks. From line `from`, as
 * many whole lines as keep the serialized reply within `page` characters; a later page names the digest the first one gave,
 * and a memory that changed in between is refused, so no page skips a line a rewrite would then drop.
 */
export async function read(tx: Tx, ws: WorkspaceId, agent: AgentId, o: { from?: number; digest?: string; page?: number } = {}): Promise<Page | Refusal> {
  const lines = await live(tx, ws, agent);
  const digest = digestOf(lines);
  const from = o.from ?? 0;
  if (from > 0 && o.digest !== digest) return refuse("memory_changed", "memory changed since your first page: memory_read again from the start");
  const page: Page = { facts: [], size: sizeOf(lines), max: MEMORY_MAX, digest };
  for (const m of lines.slice(from)) {
    const more = { ...page, facts: [...page.facts, { date: m.day, src: m.src, fact: m.fact }], next: lines.length };
    if (o.page !== undefined && JSON.stringify(more).length > o.page && page.facts.length) break;
    page.facts = more.facts;
  }
  const next = from + page.facts.length;
  return next < lines.length ? { ...page, next } : page;
}

/** The agent's live facts, newest first, one line each, cut at MEMORY_MAX characters on a whole line. */
export async function view(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<string> {
  const { rows } = await tx.query(
    "select fact, src, to_char(day, 'YYYY-MM-DD') as day from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null order by at desc, id",
    [ws, agent],
  );
  const lines: string[] = [];
  let size = 0;
  for (const r of rows) {
    const m = Row.parse(r);
    const line = lineOf(m);
    size += line.length + (lines.length ? 1 : 0);
    if (size > MEMORY_MAX) break;
    lines.push(line);
  }
  return lines.join("\n");
}

/** The agent's live facts, newest first, each with its day and source, and when its memory last changed (a note or a forget). */
export async function facts(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<{ facts: { date: string; src: string; fact: string }[]; updated: Date | null }> {
  const { rows } = await tx.query(
    "select fact, src, to_char(day, 'YYYY-MM-DD') as day from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null order by at desc, id",
    [ws, agent],
  );
  const last = await tx.query("select max(greatest(at, coalesce(forgotten_at, at))) as at from core.memory where workspace_id = $1 and agent_id = $2", [ws, agent]);
  return { facts: rows.map((r) => Row.parse(r)).map((m) => ({ date: m.day, src: m.src, fact: m.fact })), updated: z.date().nullable().parse(last.rows[0]?.at ?? null) };
}

type Write = { attempt: string; effectKey: string; item: string };

// One memory write, claimed by its effect key: a replay returns the first answer and spends nothing.
async function claim(tx: Tx, ws: WorkspaceId, w: Write): Promise<{ fresh: true } | { fresh: false; result: unknown }> {
  const ins = await tx.query("insert into core.effects (workspace_id, effect_key, work_item, kind) values ($1, $2, $3, 'memory') on conflict do nothing", [ws, w.effectKey, w.item]);
  if (ins.rowCount) return { fresh: true };
  const { rows } = await tx.query("select result from core.effects where workspace_id = $1 and effect_key = $2", [ws, w.effectKey]);
  return { fresh: false, result: rows[0]?.result };
}
const record = (tx: Tx, ws: WorkspaceId, w: Write, result: unknown) =>
  tx.query("update core.effects set ref_id = $3, result = $4 where workspace_id = $1 and effect_key = $2", [ws, w.effectKey, w.attempt, JSON.stringify(result)]);
const Answer = z.union([z.object({ ok: z.literal(true) }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);

/** Notes one fact for the agent, under the legacy checks; secrets are redacted, a duplicate or forgotten fact refused. */
export async function note(tx: Tx, ws: WorkspaceId, agent: AgentId, n: { fact: string; src: string; day: string }, w: Write): Promise<{ ok: true } | Refusal> {
  const c = await claim(tx, ws, w);
  if (!c.fresh) return Answer.parse(c.result);
  await lock(tx, ws, agent);
  const answer = (await check(tx, ws, agent, n)) ?? (sizeOf([...(await live(tx, ws, agent)), { day: n.day, src: redactLine(n.src), fact: redactLine(n.fact) }]) > MEMORY_MAX ? refuse("memory_full", FULL) : undefined);
  if (!answer) {
    await tx.query("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [ws, agent, redactLine(n.fact), redactLine(n.src), n.day]);
  }
  const result = answer ?? { ok: true as const };
  await record(tx, ws, w, result);
  return result;
}

const redactLine = (t: string) => redact(t.replace(/\s+/g, " ").trim());

// A line's own checks: its size, its source and its shape.
function lineRefusal(fact: string, src: string): Refusal | undefined {
  if (!fact || fact.length > FACT_MAX) return refuse("bad_fact", `a fact is one statement of at most ${FACT_MAX} characters`);
  if (!src || src.length > SOURCE_MAX) return refuse("bad_source", `a source is required, at most ${SOURCE_MAX} characters`);
  if (!SOURCE.test(src)) return refuse("bad_source", "a source is a task (#12) or an https: link");
  // A task-number source is not a heading.
  const why = refusal(fact) ?? (/^#\d+$/.test(src) ? undefined : refusal(src));
  if (why) return refuse("refused", `${why}. Memory holds facts and lessons as plain statements; a standing rule goes in your handbook.`);
  return undefined;
}

async function check(tx: Tx, ws: WorkspaceId, agent: AgentId, n: { fact: string; src: string }): Promise<Refusal | undefined> {
  const fact = redactLine(n.fact);
  const src = redactLine(n.src);
  const bad = lineRefusal(fact, src);
  if (bad) return bad;
  const gone = await tx.query("select 1 from core.memory_tombstones where workspace_id = $1 and agent_id = $2 and mark = $3", [ws, agent, mark(fact)]);
  if (gone.rowCount) return refuse("forgotten", "that fact was forgotten and stays forgotten");
  const { rows } = await tx.query("select fact from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null", [ws, agent]);
  if (rows.some((r) => norm(z.string().parse(r.fact)) === norm(fact))) return refuse("duplicate", "that fact is already in memory");
  return undefined;
}

/** Forgets the one live fact containing `match` (normalised) and keeps its tombstone, so it is never noted again. */
export async function forget(tx: Tx, ws: WorkspaceId, agent: AgentId, match: string, w: Write): Promise<{ ok: true; forgotten: number } | Refusal> {
  const c = await claim(tx, ws, w);
  const Forgot = z.union([z.object({ ok: z.literal(true), forgotten: z.number() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
  if (!c.fresh) return Forgot.parse(c.result);
  await lock(tx, ws, agent);
  const m = norm(match);
  let result: { ok: true; forgotten: number } | Refusal = m.length >= 3 ? { ok: true, forgotten: 0 } : refuse("bad_fact", "quote at least 3 characters of the fact to forget");
  if ("ok" in result) {
    const { rows } = await tx.query("select id, fact from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null", [ws, agent]);
    const matches = rows.map((r) => z.object({ id: z.string(), fact: z.string() }).parse(r)).filter((r) => norm(r.fact).includes(m));
    // The fact quoted in full wins, so a short fact inside a longer one can still be forgotten.
    const exact = matches.filter((r) => norm(r.fact) === m);
    const gone = exact.length ? exact : matches;
    const [one, ...more] = gone;
    // One fact a call: a match that names several forgets none, since a forgotten fact is never noted again.
    if (more.length) result = refuse("ambiguous", `that matches ${gone.length} facts: quote more of the one to forget`);
    else if (!one) result = refuse("not_found", "no fact in memory matches that");
    else {
      await tx.query("update core.memory set forgotten_at = now() where workspace_id = $1 and id = $2", [ws, one.id]);
      await tx.query("insert into core.memory_tombstones (workspace_id, agent_id, mark) values ($1, $2, $3) on conflict do nothing", [ws, agent, mark(one.fact)]);
      result = { ok: true, forgotten: 1 };
    }
  }
  await record(tx, ws, w, result);
  return result;
}

/**
 * Replaces the agent's memory with `facts` to compact it (legacy memory_rewrite): a line kept unchanged stays as it is, a new
 * or changed line passes a note's checks and keeps its date, and every line left out is forgotten for good. `digest` is the
 * one `read` returned: a memory that changed since is refused, so a rewrite never drops a line it did not see.
 */
export async function rewrite(tx: Tx, ws: WorkspaceId, agent: AgentId, r: { facts: { date: string; src: string; fact: string }[]; digest: string }, w: Write): Promise<{ ok: true; size: number; forgotten: number } | Refusal> {
  const c = await claim(tx, ws, w);
  const Rewrote = z.union([z.object({ ok: z.literal(true), size: z.number(), forgotten: z.number() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
  if (!c.fresh) return Rewrote.parse(c.result);
  await lock(tx, ws, agent);
  const result = await rewriteOnce(tx, ws, agent, r);
  await record(tx, ws, w, result);
  return result;
}

async function rewriteOnce(tx: Tx, ws: WorkspaceId, agent: AgentId, r: { facts: { date: string; src: string; fact: string }[]; digest: string }): Promise<{ ok: true; size: number; forgotten: number } | Refusal> {
  const now = await live(tx, ws, agent);
  if (r.digest !== digestOf(now)) return refuse("memory_changed", "memory changed since you read it: memory_read again, then rewrite");
  const next: { id?: string; day: string; src: string; fact: string }[] = [];
  for (const [n, raw] of r.facts.entries()) {
    const kept = now.find((m) => m.day === raw.date && m.src === raw.src && m.fact === raw.fact);
    const l = kept ?? { day: raw.date, src: redactLine(raw.src), fact: redactLine(raw.fact) };
    if (!kept) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(l.day) || Number.isNaN(Date.parse(l.day)) || new Date(`${l.day}T00:00:00Z`).toISOString().slice(0, 10) !== l.day) return refuse("bad_date", `facts[${n}] needs its date as YYYY-MM-DD`);
      const bad = lineRefusal(l.fact, l.src);
      if (bad) return bad;
      const gone = await tx.query("select 1 from core.memory_tombstones where workspace_id = $1 and agent_id = $2 and mark = $3", [ws, agent, mark(l.fact)]);
      if (gone.rowCount) return refuse("forgotten", `facts[${n}] was forgotten and stays forgotten`);
    }
    if (next.some((x) => norm(x.fact) === norm(l.fact))) return refuse("duplicate", `facts[${n}] repeats an earlier line`);
    next.push(l);
  }
  if (sizeOf(next) > MEMORY_MAX) return refuse("memory_full", `the rewrite is ${sizeOf(next)} characters, over ${MEMORY_MAX}: merge or drop more lines`);
  const dropped = now.filter((m) => !next.some((x) => x.id === m.id));
  for (const m of dropped) {
    await tx.query("update core.memory set forgotten_at = now() where workspace_id = $1 and id = $2", [ws, m.id]);
    // A line merged into a new one is not forgotten as a fact: only a fact no line carries any more stays out.
    if (!next.some((x) => norm(x.fact) === norm(m.fact))) await tx.query("insert into core.memory_tombstones (workspace_id, agent_id, mark) values ($1, $2, $3) on conflict do nothing", [ws, agent, mark(m.fact)]);
  }
  for (const l of next) if (!l.id) await tx.query("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [ws, agent, l.fact, l.src, l.day]);
  return { ok: true, size: sizeOf(next), forgotten: dropped.length };
}

/**
 * The cutover's entry (phase 8): one agent's legacy facts and tombstones, as they were. Each fact is redacted like a note
 * and cut at a word to `FACT_MAX`; one already live (same normal form) is skipped, so a re-run adds nothing. It is not
 * an attempt's write: no effect key. Returns the facts it had to cut.
 */
export async function importMemory(tx: Tx, ws: WorkspaceId, agent: AgentId, facts: { fact: string; src: string; day: string }[], marks: string[]): Promise<{ cut: string[] }> {
  const cut: string[] = [];
  const { rows } = await tx.query("select fact from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null", [ws, agent]);
  const live = new Set(rows.map((r) => norm(z.string().parse(r.fact))));
  for (const f of facts) {
    let fact = redactLine(f.fact);
    if (fact.length > FACT_MAX) {
      cut.push(fact.slice(0, 60));
      const head = fact.slice(0, FACT_MAX);
      const space = head.lastIndexOf(" ");
      fact = (space > 0 ? head.slice(0, space) : head).trimEnd();
    }
    if (!fact || live.has(norm(fact)) || CREDENTIAL.some((re) => re.test(fact) || re.test(f.src))) continue;
    live.add(norm(fact));
    await tx.query("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, $5)", [ws, agent, fact, redactLine(f.src).slice(0, SOURCE_MAX), f.day]);
  }
  for (const m of marks) await tx.query("insert into core.memory_tombstones (workspace_id, agent_id, mark) values ($1, $2, $3) on conflict do nothing", [ws, agent, m]);
  return { cut };
}

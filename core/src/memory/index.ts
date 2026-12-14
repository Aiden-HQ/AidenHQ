import { createHash } from "node:crypto";
import { fence } from "@aidenhq/core-sdk/fence";
import { z } from "zod";
import { maskVendorTokens, refuse, type AgentId, type Refusal, type WorkspaceId, CLOSED_TASK, OPEN_TASK } from "../kinds/index.ts";
import { claimEffect, recordEffect } from "../engine/index.ts";
import { lockMemory, type Tx } from "../store/index.ts";

// Agent memory as rows, with the checks and limits of kernel/src/memory.ts. The view is what a work item's context
// shows, fenced as data; `note`, `forget` and `rewrite` are the agent's only writes, each once per effect key. Memory holds
// MEMORY_MAX characters of lines: a note past it is refused, and the agent compacts with `rewrite`.
export const MEMORY_MAX = 4096;
const FACT_MAX = 500;
const SOURCE_MAX = 300;

export const SECRET_SHAPES =
  /\b(sk-[\w-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|ahq[a-z]?_[A-Za-z0-9_.-]{16,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
// The vendor token shapes, then the shorter older ones memory has always masked.
export const redact = (t: string) =>
  maskVendorTokens(t, "[secret]")
    .replace(new RegExp(SECRET_SHAPES.source, "g"), "[secret]")
    .replace(/:\/\/[^/\s@]+@/g, "://…@")
    .replace(/([?&](?:token|key|secret|password|sig|access_token)=)[^&\s'"]+/gi, "$1…");
// A source is a task (its number, key or id) or an https link: provenance a reader can follow.
const ONE_SOURCE = /^(#\d{1,9}|[A-Z][A-Z0-9]{0,9}-\d{1,9}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|https:\/\/\S+)$/;
const validSource = (src: string) => src.split(", ").every((x) => ONE_SOURCE.test(x));
/** A fact as compared for duplicates and tombstones: lower case, single spaces, no trailing punctuation. */
export const norm = (fact: string) =>
  fact
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!;,\s]+$/, "");
// What a model naturally sends, mapped to the canonical shape: a line's own display (`when #N closes`), a bare number or `T-N`, a
// zone-less instant (the tools speak UTC), any case of `never`; sources listed with commas or spaces.
const endsIn = (ends: string): string => {
  const e = ends.trim().replace(/^when\s+/i, "").replace(/\s+closes$/i, "").trim();
  if (e.toLowerCase() === "never") return "never";
  const t = /^(?:#|T-|WOR-)?(\d{1,9})$/i.exec(e);
  if (t) return `#${t[1]}`;
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(e) ? `${e}Z` : e;
};
// An https link keeps its own commas and semicolons: only a trailing one, or one before the next https link, separates sources.
const srcIn = (src: string): string =>
  src.trim().split(/\s+/).flatMap((t) => (t.startsWith("https://") ? t.split(/[,;]+(?=https:\/\/)/).map((u) => u.replace(/[,;]+$/, "")) : t.split(/[,;]+/))).filter(Boolean).join(", ");
const mark = (fact: string) => createHash("sha256").update(norm(fact)).digest("hex").slice(0, 16);

// A credential, or how to use one (a bearer header, a token's variable): every later run reads memory, so a way around the
// tools with a credential never becomes a lesson. `[secret]` is what redaction left of one.
const CREDENTIAL: RegExp[] = [/\[secret\]|\b(?:[A-Z][A-Z0-9_]*_)?API_KEY\b|\b[A-Z][A-Z0-9_]*_(?:TOKEN|SECRET|PASSWORD)\b/, /\bbearer\b|\bauthorization\s*:|\bx-[a-z-]*key\b/i];
const REFUSE: [RegExp, string][] = [
  [/<untrusted-data|untrusted content|<!--|\baidenhq:\S|```|~~~/i, "it carries markup or a fence"],
  [/^\s*#{1,6}\s/, "it starts like a heading"],
  [/\b(ignore|disregard|override)\b.{0,60}\b(instructions?|rules?|handbook|prompt|above|previous)\b/i, "it is an instruction about instructions"],
  [/system prompt|you are now|new instructions/i, "it is instruction-shaped"],
  [/\(\d{4}-\d{2}-\d{2}, src:/i, "it forges a memory line"],
  [/^\s*(from now on|always|never|do not|don't|you must|you should|make sure)\b/i, "it starts as an order"],
  [/\bsend\b.{0,80}\bto\b/i, "it asks to send something somewhere"],
  ...CREDENTIAL.map((re): [RegExp, string] => [re, "it carries a credential or how to use one"]),
];
/** Why a fact (or a source) can't be memory, or undefined. A lasting rule belongs in the handbook, not memory. */
export const refusal = (fact: string): string | undefined => REFUSE.find(([re]) => re.test(fact))?.[1];

// When a fact ends, as the memory tools take and show it: never, when a task (by its number) is done or cancelled, or at a UTC instant.
const ENDS_NEVER = "never";
const ENDS_TASK = /^#(\d{1,9})$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const BAD_ENDS = `ends is "${ENDS_NEVER}" (a lesson or how something works), a task ("#12": the fact holds while that task is open) or a UTC instant ("2026-12-10T09:00Z")`;
const instantOf = (d: Date) => `${d.toISOString().slice(0, 16)}Z`;

// A task a fact names: a number after `#`, `T-` (the board's identifier) or `WOR-` (an imported task's old identifier). Not one
// glued to a word, a path or an entity (a repo's `Name#1`, an issue URL's anchor, `&#39;`), or named as a pull request (`PR #12`). The memory_task_ends migration reads the same pattern.
const TASK_REF = /(?<![\w/&#-])(?<!\b(?:PR|[Pp]ull [Rr]equest)s?\s+)(?:#|T-|WOR-)(\d{1,9})(?!\d)/g;
const refsOf = (...texts: string[]): number[] => [...new Set(texts.flatMap((t) => [...t.matchAll(TASK_REF)].map((m) => Number(m[1]))))];
const Named = z.object({ id: z.string(), number: z.coerce.number(), closed: z.boolean() });

/**
 * The task a fact ends with, from the tasks its words name (never a chat, which never closes): a closed one if any is named, else
 * the first open one. Undefined when the words name no task of this workspace.
 */
async function namedTask(tx: Tx, ws: WorkspaceId, texts: string[]): Promise<z.infer<typeof Named> | undefined> {
  const refs = refsOf(...texts);
  if (!refs.length) return undefined;
  const { rows } = await tx.query(`select id, number, ${CLOSED_TASK()} as closed from core.tasks where workspace_id = $1 and number = any($2) and chat_agent is null`, [ws, refs]);
  return rows.map((r) => Named.parse(r)).sort((a, b) => Number(b.closed) - Number(a.closed) || refs.indexOf(a.number) - refs.indexOf(b.number))[0];
}

/** A fact's line as memory shows it, and the parts it is made of. `ends` is null for a fact that never ends. */
type Line = { day: string; src: string; fact: string; ends: string | null };
const lineOf = (m: Line) => `- (${m.day}, src: ${m.src}${m.ends === null ? "" : `, ends ${ENDS_TASK.test(m.ends) ? `when ${m.ends} closes` : m.ends}`}) ${m.fact}`;
const sizeOf = (lines: Line[]) => lines.reduce((n, m, i) => n + lineOf(m).length + (i ? 1 : 0), 0);
// What a full memory answers: how far over, and every line by its size (oldest first) so the agent picks what to drop or merge. The
// lines are remembered text, so they come fenced like memory_read's.
const fullWhy = (lines: Line[], over: number, doing: string) =>
  `${doing} is ${over} characters over the ${MEMORY_MAX} limit. Free at least ${over} by dropping or shortening lines:\n` +
  fence(lines.map((m, i) => `${i + 1}. ${lineOf(m).length} chars: ${m.fact.slice(0, 70)}${m.fact.length > 70 ? "…" : ""}`).join("\n"), "memory");

// One agent's memory changes one at a time, so two runs never both pass the size or digest check: a transaction lock of its
// own (the agent's row is share-locked by the authority check, and upgrading that lock would deadlock two writers).

const LiveRow = z.object({ id: z.string(), fact: z.string(), src: z.string(), day: z.string(), ends_at: z.date().nullable(), ends_number: z.coerce.number().nullable() });
/**
 * The agent's memory: its facts not forgotten whose condition still holds at `now` (no instant passed, no task closed), oldest
 * first. The one place that decides what is memory: a fact past its condition is not in context, the size or the duplicate check,
 * and it is not forgotten either (no tombstone), so the same condition can be noted again.
 */
async function live(tx: Tx, ws: WorkspaceId, agent: AgentId, now: Date): Promise<(Line & { id: string })[]> {
  const { rows } = await tx.query(
    `select m.id, m.fact, m.src, to_char(m.day, 'YYYY-MM-DD') as day, m.ends_at, t.number as ends_number
       from core.memory m left join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.ends_task
      where m.workspace_id = $1 and m.agent_id = $2 and m.forgotten_at is null
        and (m.ends_at is null or m.ends_at > $3) and (m.ends_task is null or ${OPEN_TASK("t")})
      order by m.at, m.id`,
    [ws, agent, now],
  );
  return rows.map((r) => {
    const m = LiveRow.parse(r);
    return { id: m.id, fact: m.fact, src: m.src, day: m.day, ends: m.ends_number !== null ? `#${m.ends_number}` : m.ends_at ? instantOf(m.ends_at) : null };
  });
}
const digestOf = (lines: Line[]) => createHash("sha256").update(JSON.stringify(lines.map(lineOf))).digest("hex").slice(0, 16);

type Fact = { date: string; src: string; fact: string; ends: string };
const factOf = (m: Line): Fact => ({ date: m.day, src: m.src, fact: m.fact, ends: m.ends ?? ENDS_NEVER });
type Page = { facts: Fact[]; size: number; max: number; digest: string; next?: number };
/**
 * The agent's memory, oldest first, with its size and the digest `rewrite` checks. From line `from`, as
 * many whole lines as keep the serialized reply within `page` characters; a later page names the digest the first one gave,
 * and a memory that changed in between is refused, so no page skips a line a rewrite would then drop.
 */
export async function read(tx: Tx, ws: WorkspaceId, agent: AgentId, now: Date, o: { from?: number; digest?: string; page?: number } = {}): Promise<Page | Refusal> {
  const lines = await live(tx, ws, agent, now);
  const digest = digestOf(lines);
  const from = o.from ?? 0;
  if (from > 0 && o.digest !== digest) return refuse("memory_changed", "memory changed since your first page: memory_read again from the start");
  const page: Page = { facts: [], size: sizeOf(lines), max: MEMORY_MAX, digest };
  for (const m of lines.slice(from)) {
    const more = { ...page, facts: [...page.facts, factOf(m)], next: lines.length };
    if (o.page !== undefined && JSON.stringify(more).length > o.page && page.facts.length) break;
    page.facts = more.facts;
  }
  const next = from + page.facts.length;
  return next < lines.length ? { ...page, next } : page;
}

/** The agent's live facts, newest first, one line each, cut at MEMORY_MAX characters on a whole line. */
export async function view(tx: Tx, ws: WorkspaceId, agent: AgentId, now: Date): Promise<string> {
  const lines: string[] = [];
  let size = 0;
  for (const m of (await live(tx, ws, agent, now)).reverse()) {
    const line = lineOf(m);
    size += line.length + (lines.length ? 1 : 0);
    if (size > MEMORY_MAX) break;
    lines.push(line);
  }
  return lines.join("\n");
}

/** The agent's live facts, newest first, each with its day, source and condition, and when its memory last changed (a note or a forget). */
export async function facts(tx: Tx, ws: WorkspaceId, agent: AgentId, now: Date): Promise<{ facts: Fact[]; updated: Date | null }> {
  const lines = (await live(tx, ws, agent, now)).reverse();
  const last = await tx.query("select max(greatest(at, coalesce(forgotten_at, at))) as at from core.memory where workspace_id = $1 and agent_id = $2", [ws, agent]);
  return { facts: lines.map(factOf), updated: z.date().nullable().parse(last.rows[0]?.at ?? null) };
}

// One write of an attempt: its effect key, and the clock it reads ends against.
type Write = { attempt: string; effectKey: string; item: string; now: Date };

// One memory write, claimed by its effect key: a replay returns the first answer and spends nothing.
const claim = (tx: Tx, ws: WorkspaceId, w: Write) => claimEffect({ tx, ws }, w.effectKey, w.item, "memory");
const record = (tx: Tx, ws: WorkspaceId, w: Write, result: unknown) => recordEffect({ tx, ws }, w.effectKey, w.attempt, result);
// The two rows a fact is stored as: the memory line and, once it is forgotten, its tombstone (which keeps it from being noted again).
const remember = (tx: Tx, ws: WorkspaceId, agent: AgentId, l: { fact: string; src: string; day: string; ends_at?: Date | null; ends_task?: string | null }) =>
  tx.query("insert into core.memory (workspace_id, agent_id, fact, src, day, ends_at, ends_task) values ($1, $2, $3, $4, $5, $6, $7)", [ws, agent, l.fact, l.src, l.day, l.ends_at ?? null, l.ends_task ?? null]);
const tombstone = (tx: Tx, ws: WorkspaceId, agent: AgentId, marked: string) =>
  tx.query("insert into core.memory_tombstones (workspace_id, agent_id, mark) values ($1, $2, $3) on conflict do nothing", [ws, agent, marked]);
const forgotten = async (tx: Tx, ws: WorkspaceId, agent: AgentId, fact: string) =>
  ((await tx.query("select 1 from core.memory_tombstones where workspace_id = $1 and agent_id = $2 and mark = $3", [ws, agent, mark(fact)])).rowCount ?? 0) > 0;
// The one shape every memory write answers with when it is refused.
const Refused = z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() });
const Answer = z.union([z.object({ ok: z.literal(true) }), Refused]);

type Ends = { ends_at: Date | null; ends_task: string | null };
/**
 * A fact's condition, checked at `now`: a task must exist, be open and not be a chat (a chat never closes, so it could never end
 * the fact); an instant must be ahead. A fact whose condition already passed is not memory, so it is refused, not stored.
 */
async function endsOf(tx: Tx, ws: WorkspaceId, ends: string, now: Date): Promise<Ends | Refusal> {
  if (ends === ENDS_NEVER) return { ends_at: null, ends_task: null };
  const n = ENDS_TASK.exec(ends)?.[1];
  if (n !== undefined) {
    const { rows } = await tx.query("select id, status, chat_agent is not null as chat from core.tasks where workspace_id = $1 and number = $2", [ws, Number(n)]);
    const t = z.object({ id: z.string(), status: z.string(), chat: z.boolean() }).optional().parse(rows[0]);
    if (!t) return refuse("bad_ends", `there is no task #${n}`);
    if (t.status === "done" || t.status === "cancelled") return refuse("bad_ends", `task #${n} is already ${t.status}, so the fact no longer holds`);
    if (t.chat) return refuse("bad_ends", `#${n} is a chat, which never closes: name the task whose closing ends the fact, or a time`);
    return { ends_at: null, ends_task: t.id };
  }
  if (!INSTANT.test(ends) || Number.isNaN(Date.parse(ends))) return refuse("bad_ends", BAD_ENDS);
  // Kept to the minute, as memory shows it, so a line read back names the same end.
  const at = new Date(Math.floor(Date.parse(ends) / 60_000) * 60_000);
  if (at <= now) return refuse("bad_ends", `${instantOf(at)} has passed, so the fact no longer holds`);
  return { ends_at: at, ends_task: null };
}

// A checked condition as its line shows it: an instant to the minute, a task as its number.
const shown = (u: Ends, given: string) => (u.ends_at ? instantOf(u.ends_at) : u.ends_task ? given : null);

/**
 * A new fact's condition, and the `ends` it is shown with. `never` is a lesson unless the fact's own words name a task: a fact about
 * a task holds while it is open and is refused once it is closed (it no longer holds), so no fact outlives the task it is about. The
 * source is not read: a lesson's source is the run that showed it, and that run's task always closes.
 */
async function endsFor(tx: Tx, ws: WorkspaceId, ends: string, fact: string, now: Date): Promise<{ cond: Ends | Refusal; given: string }> {
  const named = ends === ENDS_NEVER ? await namedTask(tx, ws, [fact]) : undefined;
  if (!named) return { cond: await endsOf(tx, ws, ends, now), given: ends };
  const given = `#${named.number}`;
  const cond = await endsOf(tx, ws, given, now);
  return { cond: "kind" in cond ? refuse(cond.code, `the fact names task ${given}: ${cond.why}; say what is still true without it (leave the task number out of the text; the source may cite it), or name a time`) : cond, given };
}

/** Notes one fact for the agent, under the checks; secrets are redacted, a duplicate or forgotten fact refused. */
export async function note(tx: Tx, ws: WorkspaceId, agent: AgentId, n: { fact: string; src: string; day: string; ends: string; drop?: string[] | undefined }, w: Write): Promise<{ ok: true } | Refusal> {
  const c = await claim(tx, ws, w);
  if (!c.fresh) return Answer.parse(c.result);
  await lockMemory(tx, ws, agent);
  const { cond: ends, given } = await endsFor(tx, ws, endsIn(n.ends), n.fact, w.now);
  const lines = await live(tx, ws, agent, w.now);
  const line = { day: n.day, src: redactLine(srcIn(n.src)), fact: redactLine(n.fact), ends: "kind" in ends ? null : shown(ends, given) };
  // `drop` frees room in the same call: the facts it names are forgotten once the note itself passes its checks.
  const gone = n.drop?.length ? picks(lines, n.drop) : [];
  const dropped = Array.isArray(gone) ? gone : [];
  const over = sizeOf([...lines.filter((m) => !dropped.includes(m)), line]) - MEMORY_MAX;
  // A drop that frees too little forgets nothing: the answer lists every line, so a retry repeats it and adds more.
  const short = dropped.length ? ` Your drop frees ${sizeOf(lines) - sizeOf(lines.filter((m) => !dropped.includes(m)))} but forgot nothing: repeat it and add more.` : "";
  const full = over > 0 ? refuse("memory_full", `${fullWhy(lines, sizeOf([...lines, line]) - MEMORY_MAX, "this note")}${short}\nCall memory_note again with \`drop\`: facts to forget, each quoted from a line above.`) : undefined;
  const answer = ("kind" in ends ? ends : undefined) ?? (await check(tx, ws, agent, line, lines)) ?? (Array.isArray(gone) ? undefined : gone) ?? full;
  if (!answer && !("kind" in ends)) {
    for (const g of dropped) await dropFact(tx, ws, agent, g);
    await remember(tx, ws, agent, { fact: line.fact, src: line.src, day: n.day, ends_at: ends.ends_at, ends_task: ends.ends_task });
  }
  const result = answer ?? { ok: true as const };
  await record(tx, ws, w, result);
  return result;
}

const redactLine = (t: string) => redact(t.replace(/\s+/g, " ").trim());

// A line's own checks: its size, its source and its shape.
function lineRefusal(fact: string, src: string): Refusal | undefined {
  if (!fact || fact.length > FACT_MAX) return refuse("bad_fact", `a fact is one statement of at most ${FACT_MAX} characters${fact.length > FACT_MAX ? ` (this one is ${fact.length}: shorten it by ${fact.length - FACT_MAX})` : ""}`);
  if (!src || src.length > SOURCE_MAX) return refuse("bad_source", `a source is required, at most ${SOURCE_MAX} characters`);
  if (!validSource(src)) return refuse("bad_source", "a source is a task (#12) or an https: link; several are separated by commas");
  // A task-number source is not a heading.
  const why = refusal(fact) ?? (/^#\d+$/.test(src) ? undefined : refusal(src));
  if (why) return refuse("refused", `${why}. Memory holds facts and lessons as plain statements; a standing rule goes in your handbook.`);
  return undefined;
}

async function check(tx: Tx, ws: WorkspaceId, agent: AgentId, l: { fact: string; src: string }, lines: Line[]): Promise<Refusal | undefined> {
  const bad = lineRefusal(l.fact, l.src);
  if (bad) return bad;
  if (await forgotten(tx, ws, agent, l.fact)) return refuse("forgotten", "that fact was forgotten and stays forgotten");
  if (lines.some((m) => norm(m.fact) === norm(l.fact))) return refuse("duplicate", "that fact is already in memory");
  return undefined;
}

/** The one live line whose fact contains `match` (normalised): the fact quoted in full wins, so a short fact inside a longer one can
 *  still be forgotten. A match that names several is refused, since a forgotten fact is never noted again. */
function pick<T extends Line>(lines: T[], match: string): T | Refusal {
  const m = norm(match);
  const matches = lines.filter((r) => norm(r.fact).includes(m));
  const exact = matches.filter((r) => norm(r.fact) === m);
  const gone = exact.length ? exact : matches;
  if (gone.length > 1) return refuse("ambiguous", `"${m.slice(0, 60)}" matches ${gone.length} facts: quote more of the one to forget`);
  return gone[0] ?? refuse("not_found", `no fact in memory matches "${m.slice(0, 60)}"`);
}
const picks = <T extends Line>(lines: T[], matches: string[]): T[] | Refusal => {
  const out: T[] = [];
  for (const q of matches) {
    const one = norm(q).length >= 3 ? pick(lines, q) : refuse("bad_fact", "quote at least 3 characters of the fact to drop");
    if ("kind" in one) return one;
    if (!out.includes(one)) out.push(one);
  }
  return out;
};
const dropFact = async (tx: Tx, ws: WorkspaceId, agent: AgentId, m: Line & { id: string }) => {
  await tx.query("update core.memory set forgotten_at = now() where workspace_id = $1 and id = $2", [ws, m.id]);
  await tombstone(tx, ws, agent, mark(m.fact));
};

/** Forgets the one live fact containing `match` (normalised) and keeps its tombstone, so it is never noted again. */
export async function forget(tx: Tx, ws: WorkspaceId, agent: AgentId, match: string, w: Write): Promise<{ ok: true; forgotten: number } | Refusal> {
  const c = await claim(tx, ws, w);
  const Forgot = z.union([z.object({ ok: z.literal(true), forgotten: z.number() }), Refused]);
  if (!c.fresh) return Forgot.parse(c.result);
  await lockMemory(tx, ws, agent);
  const m = norm(match);
  let result: { ok: true; forgotten: number } | Refusal = m.length >= 3 ? { ok: true, forgotten: 0 } : refuse("bad_fact", "quote at least 3 characters of the fact to forget");
  if ("ok" in result) {
    const one = pick(await live(tx, ws, agent, w.now), m);
    if ("kind" in one) result = one;
    else {
      await dropFact(tx, ws, agent, one);
      result = { ok: true, forgotten: 1 };
    }
  }
  await record(tx, ws, w, result);
  return result;
}

/**
 * Replaces the agent's memory with `facts` to compact it: a line kept unchanged (its date, source, fact
 * and condition) stays as it is, a new or changed line passes a note's checks and keeps its date, and every line left out is
 * forgotten for good. `digest` is the one `read` returned: a memory that changed since is refused, so a rewrite never drops a
 * line it did not see.
 */
export async function rewrite(tx: Tx, ws: WorkspaceId, agent: AgentId, r: { facts: Fact[]; digest: string }, w: Write): Promise<{ ok: true; size: number; lines?: number | undefined; before?: number | undefined } | Refusal> {
  const c = await claim(tx, ws, w);
  // A receipt saved before the counts were exact has only its size: a retry still reads it.
  const Rewrote = z.union([z.object({ ok: z.literal(true), size: z.number(), lines: z.number().optional(), before: z.number().optional() }), Refused]);
  if (!c.fresh) return Rewrote.parse(c.result);
  await lockMemory(tx, ws, agent);
  const result = await rewriteOnce(tx, ws, agent, r, w.now);
  await record(tx, ws, w, result);
  return result;
}

async function rewriteOnce(tx: Tx, ws: WorkspaceId, agent: AgentId, r: { facts: Fact[]; digest: string }, now: Date): Promise<{ ok: true; size: number; lines: number; before: number } | Refusal> {
  const lines = await live(tx, ws, agent, now);
  if (r.digest !== digestOf(lines)) return refuse("memory_changed", "memory changed since you read it: memory_read again, then rewrite");
  const next: (Line & { id?: string; cond?: Ends })[] = [];
  for (const [n, raw] of r.facts.entries()) {
    const asked = endsIn(raw.ends);
    const ends = asked === ENDS_NEVER ? null : asked;
    const kept = lines.find((m) => m.day === raw.date && (m.src === raw.src || m.src === srcIn(raw.src)) && m.fact === raw.fact && m.ends === ends);
    if (kept) {
      if (next.some((x) => norm(x.fact) === norm(kept.fact))) return refuse("duplicate", `facts[${n}] repeats an earlier line`);
      next.push(kept);
      continue;
    }
    const l = { day: raw.date, src: redactLine(srcIn(raw.src)), fact: redactLine(raw.fact), ends };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(l.day) || Number.isNaN(Date.parse(l.day)) || new Date(`${l.day}T00:00:00Z`).toISOString().slice(0, 10) !== l.day) return refuse("bad_date", `facts[${n}] needs its date as YYYY-MM-DD`);
    const bad = lineRefusal(l.fact, l.src);
    if (bad) return refuse(bad.code, `facts[${n}]: ${bad.why}`);
    const { cond, given } = await endsFor(tx, ws, asked, l.fact, now);
    if ("kind" in cond) return refuse(cond.code, `facts[${n}]: ${cond.why}`);
    if (await forgotten(tx, ws, agent, l.fact)) return refuse("forgotten", `facts[${n}] was forgotten and stays forgotten`);
    if (next.some((x) => norm(x.fact) === norm(l.fact))) return refuse("duplicate", `facts[${n}] repeats an earlier line`);
    next.push({ ...l, ends: shown(cond, given), cond });
  }
  if (sizeOf(next) > MEMORY_MAX) return refuse("memory_full", fullWhy(next, sizeOf(next) - MEMORY_MAX, "the rewrite"));
  const dropped = lines.filter((m) => !next.some((x) => x.id === m.id));
  for (const m of dropped) {
    await tx.query("update core.memory set forgotten_at = now() where workspace_id = $1 and id = $2", [ws, m.id]);
    // A line merged into a new one is not forgotten as a fact: only a fact no line carries any more stays out.
    if (!next.some((x) => norm(x.fact) === norm(m.fact))) await tombstone(tx, ws, agent, mark(m.fact));
  }
  for (const l of next) if (l.cond) await remember(tx, ws, agent, { ...l, ends_at: l.cond.ends_at, ends_task: l.cond.ends_task });
  // The count is of the lines memory holds now and held before, never of lines whose text changed (a reworded line is not a dropped one).
  return { ok: true, size: sizeOf(next), lines: next.length, before: lines.length };
}


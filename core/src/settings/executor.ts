import { z } from "zod";
import type { ToolRow } from "../tool-rows/index.ts";
import { Actor, AgentId, Authority, inputSchema, refuse, type AttemptRef, type Refusal, type WorkspaceId, ownerSaid } from "../kinds/index.ts";
import { holds } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { canonicalJson } from "@aidenhq/core-sdk";
import { FENCE_CLOSE, FENCE_OPEN } from "@aidenhq/core-sdk/fence";
import { COMPILER_SECTIONS, compilerCatalog, compilerSuffixStart, findCompilerLabel, findCompilerSection, type CompilerCatalog } from "../loop/index.ts";
import type { Executor, ToolCall, ToolPorts } from "../writes/index.ts";
import { lastRevision, ownerSet, rate, validateSettings } from "./authority.ts";
import { ModuleValue, Subject, SubjectIn, subjectKey, withDecision } from "./decide.ts";
import { kindOf, type KindCtx, type SettingsPorts } from "./kinds.ts";
import { ctxOf, parseChanges, read, save } from "./revisions.ts";
import { Effective, sayChange } from "./say.ts";

// The `core` connection: settings changes an agent makes through the write record, so they share its review, its
// owner decisions and its effect keys with every other write.
export const CORE_CONNECTION = "core";
const takesBase = (tool: string) => tool === "change_settings" || tool === "change_authority";

const ChangeIn = z.object({
  subject: SubjectIn.describe("what changes: a setting by key, an agent field, a grant, a schedule field, a module or a marketplace"),
  value: z.unknown().describe("the new value; null resets the subject to its default"),
  base: z.number().int().min(0).describe("the subject's revision you read"),
});
// The same change once its agent is read to its id: what is rated, bound, reviewed and saved.
const Change = ChangeIn.extend({ subject: Subject });
// Stripping, not strict: anything else the agent sends (a `bound` of its own, a made-up flag) is dropped before binding.
// `quote`: the owner's own words asking for this change, copied exactly: it lets an agent change a subject the owner set.
const ChangesIn = z.object({ changes: z.array(ChangeIn).min(1).max(50), quote: z.string().max(2_000).optional().describe("only to change a subject the owner set (its `set by` shows it): the owner's own words asking for this change, copied exactly from their message this run answers, or from the parent chat a self-task was filed from") });
// One plain line each, so a decision can never add lines or headings to the profile.
const Line = z.string().trim().max(500).regex(/^[^\n\r]*$/, "one line");
// The owner's words a decision rests on: whole sentences as long as the routine-run quote, or one whole short message ("Use UTC.").
const OWNER_WORDS_MIN = 12;
const DecisionIn = z.object({ decision: Line.min(2), replaces: Line.optional() });
// self_change: the caller's typed change to itself. Only its own rules today; a change naming another agent is refused in prepare.
const SelfIn = z.object({
  changes: z.array(z.object({ kind: z.literal("rules"), agent: z.string().optional(), text: z.string().max(120_000) })).min(1).max(1),
  why: z.string().min(1).max(1000),
  quote: z.string().max(2_000).optional(),
});
// `ownerAsked`: the core read `quote` in the owner's own words this run answers, when the call was prepared.
const Bound = z.object({ rating: z.enum(["plain", "authority", "owner_only"]), actor: AgentId, effective: z.unknown(), ownerAsked: z.boolean().default(false), quote: z.string().optional() });
const Prepared = ChangesIn.extend({ changes: z.array(Change).min(1).max(50), bound: Bound });
type Changes = { changes: z.infer<typeof Change>[]; quote?: string | undefined };

const changesSchema = inputSchema(ChangesIn);

// A valid call (base 0 stands for the revision read), typed against the schema: a refused call is shown the shape it should have sent (a pause of one schedule).
const EXAMPLE: z.input<typeof ChangesIn> = { changes: [{ subject: { kind: "schedule", schedule: "<full uuid>", field: "paused" }, value: true, base: 0 }] };
const EXAMPLE_JSON = JSON.stringify(EXAMPLE);

/** The first failing field of a rejected call, by its path, with the shape that is accepted. */
function badShape(e: z.ZodError): Refusal {
  const i = e.issues[0];
  const at = i?.path.length ? i.path.join(".").slice(0, 100) : "(the call)";
  return refuse("bad_args", `${at}: ${(i?.message ?? "invalid").slice(0, 200)}. A valid call (this one pauses a schedule: send the schedule's full id and its \`paused_rev\` from fleet_status as \`base\`) looks like ${EXAMPLE_JSON}; a subject's \`kind\` is one of setting, agent, grant, schedule, module, marketplace, each with exactly its own fields`);
}

const STALE_VALUE_CHARS = 400;

/** A self_change payload that begins with the compiler's editable-section label sends only the contents under it. */
function stripOwnLabel(text: string, label: string): string {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(label)) return text;
  const rest = trimmed.slice(label.length);
  if (rest !== "" && rest[0] !== "\n" && rest[0] !== "\r") return text;
  return rest.replace(/^(?:[ \t]*\r?\n)+/, "");
}

/**
 * A change whose base is not the subject's revision now, in the words the caller can act on: the current revision to send
 * and the current value, or that the subject already holds what was asked (the other writer did the same change).
 */
type Stale = { text: string; retryable: boolean };
type StaleFailure = { error: string; retryable?: true };

function staleWords(key: string, sent: number, now: { rev: number; value: unknown }, same: boolean): Stale {
  const shown = JSON.stringify(now.value ?? null) ?? "null";
  const tail = same ? "it already holds the value you asked for: nothing to change" : `send base ${now.rev} if the change still stands`;
  return { text: `${key} is at revision ${now.rev} now, not ${sent} (its value: ${shown.length > STALE_VALUE_CHARS ? `${shown.slice(0, STALE_VALUE_CHARS)}…` : shown}): ${tail}`, retryable: !same };
}

/** An execute-time stale_base failure, retryable only when the tool takes a base and every moved subject still needs the change. */
function staleError(stale: Stale[], canRetry: boolean): StaleFailure {
  return { error: `stale_base: ${stale.map((s) => s.text).join("; ")}`, ...(canRetry && stale.every((s) => s.retryable) ? { retryable: true as const } : {}) };
}

/** Whether a reset (`value: null`) is already in effect: not explicitly overridden, and holding its seeded or blank value. */
function resetAlready(row: { subject: Subject; value: unknown; default?: unknown }, unoverridden: boolean): boolean {
  if (!unoverridden) return false;
  if (row.subject.kind === "setting") return canonicalJson(row.value ?? null) === canonicalJson(row.default ?? null);
  if (row.default !== undefined) return canonicalJson(row.value ?? null) === canonicalJson(row.default);
  const blank = kindOf(row.subject).blank?.(row.subject);
  return blank !== undefined && canonicalJson(row.value ?? null) === canonicalJson(blank.value ?? null);
}

// Compared with runs of white space ignored, so a quote survives the model's re-spacing but never its rewording or recasing
// (what is saved is the agent's copy, so it must be theirs letter for letter).
const plain = (s: string) => s.replace(/\s+/g, " ").trim();
// Their whole message, or whole sentences of it: the quote starts and ends where a sentence does, so it can never drop a
// "do not" or an "until" around it.
function said(own: string, want: string): boolean {
  if (own === want) return true;
  if (want.length < OWNER_WORDS_MIN) return false;
  for (let at = own.indexOf(want); at >= 0; at = own.indexOf(want, at + 1)) {
    const before = own.slice(0, at).trimEnd();
    const after = own.slice(at + want.length);
    // Never from inside inline code: an odd count of backticks before it means the quote starts in a quoted span.
    const inCode = (own.slice(0, at).match(/`/g)?.length ?? 0) % 2 === 1;
    if (!inCode && (before === "" || /[.!?:;]$/.test(before)) && (after.trim() === "" || /^[.!?;]/.test(after) || /[.!?]$/.test(want))) return true;
  }
  return false;
}
// The owner's own prose in a message: without hidden comments, fenced data, code blocks and quoted lines. Inline code stays: it
// is part of their sentence, and a quote must be whole sentences, so a pasted phrase in backticks is never one on its own.
// What it takes out leaves a break no quote can span, so the words on either side never join into a sentence they did not write.
const BREAK = " \u0000 ";
const prose = (text: string) =>
  text
    .replace(/<!--[\s\S]*?-->/g, BREAK)
    .split(FENCE_OPEN)
    .map((part, i) => (i === 0 ? part : part.slice(part.indexOf(FENCE_CLOSE) < 0 ? part.length : part.indexOf(FENCE_CLOSE) + FENCE_CLOSE.length)))
    .join(BREAK)
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, BREAK)
    .split("\n")
    .map((l) => (/^\s*>/.test(l) ? BREAK : l))
    .join("\n");
// A list item is a statement of its own: it starts and ends where a sentence does. Each item (its indented continuation lines
// included) is matched alone, and the lines between items as one run of prose, so a quote never spans two items, an item and
// the text around it, or drops the rest of an item.
const ITEM = /^ {0,3}(?:[-*+•]|\d{1,3}[.)])\s+/;
// An indented code block (four spaces or a tab, outside a list item) is quoted text, never their prose.
const CODE = /^(?: {4}|\t)/;
function items(text: string): string[] {
  const parts: string[] = [];
  let run: string[] = [];
  let inItem = false;
  for (const line of text.split("\n")) {
    if (ITEM.test(line)) {
      parts.push(run.join("\n"));
      run = [line.replace(ITEM, "")];
      inItem = true;
    } else if (inItem && /^\s+\S/.test(line)) {
      run.push(line);
    } else if (CODE.test(line) && line.trim() !== "") {
      // Code ends the prose around it, so no quote spans it.
      parts.push(run.join("\n"));
      run = [];
      inItem = false;
    } else {
      if (inItem) {
        parts.push(run.join("\n"));
        run = [];
        inItem = false;
      }
      run.push(line);
    }
  }
  parts.push(run.join("\n"));
  return parts.filter((p) => p.trim() !== "");
}
/** What the owner calls a subject: a setting's key and its module, an agent or routine's key, a module's name. */
async function names(tx: Tx, ws: WorkspaceId, key: string, ctx: ReturnType<typeof ctxOf>): Promise<string[]> {
  const [kind = "", id = "", rest = ""] = key.split(":");
  if (kind === "setting") {
    const d = ctx.catalog.decl(key.slice(8));
    return [key.slice(8), ...(d ? [d.module] : [])];
  }
  if (kind === "module" || kind === "marketplace") return [key.slice(kind.length + 1)];
  const keyOf = async (sql: string) => z.array(z.object({ k: z.string().nullable() })).parse((await tx.query(sql, [ws, id])).rows).flatMap((r) => (r.k === null ? [] : [r.k]));
  if (kind === "agent") return keyOf("select key as k from core.agents where workspace_id = $1 and id::text = $2");
  if (kind === "grant") return [rest, ...(await keyOf("select key as k from core.agents where workspace_id = $1 and id::text = $2"))];
  if (kind === "schedule") return keyOf("select coalesce(s.key, s.id::text) as k from core.schedules s where s.workspace_id = $1 and s.id::text = $2 union all select a.key from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id where s.workspace_id = $1 and s.id::text = $2");
  return [];
}

// A name as the owner writes it: case, spaces, punctuation, hyphens and underscores alike, as whole words ("ops" is not in "stops").
const wording = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const namesIn = (quote: string, ns: string[]) => ns.some((n) => wording(n).length > 0 && ` ${wording(quote)} `.includes(` ${wording(n)} `));

/**
 * Whether the owner's own words that this attempt's work item received (a comment with owner authority from the owner's account
 * or an attested channel), their answer to its question, or — for a change, `inherited` — the input of the run that filed this
 * self-task under its own task, contain `quote`: a standing decision rests on what the owner said in that run's input. The
 * decision tool never inherits: the words it records must be this run's. The answer is the newest matching input's time, so a
 * change can refuse words older than the owner's latest setting of that subject. Their operator's post counts: it comes in as
 * the owner's own account, labelled in code from how it came in. Text carrying an `aidenhq-` marker (a
 * passed-on or relayed comment, or a typed-in label) and a forwarded message are never theirs, and text they quote or fence (a
 * blockquote, a code block, fenced data) is not their prose.
 */
async function ownerSaidAt(tx: Tx, ref: AttemptRef, quote: string, inherited = false): Promise<Date | undefined> {
  const { rows } = await tx.query(
    `select n.sender, n.body->>'body' as text, n.at as at from core.attempts at
       join core.work_items wi on wi.workspace_id = at.workspace_id and wi.id = at.work_item
       join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
     where at.workspace_id = $1 and at.id = $2 and n.authority = 'owner' and n.body->>'kind' = 'comment'
     union all
     -- A self-task filed from the chat: change_settings sends a non-plain change there, and the owner's words stay on the
     -- parent task, in the input of the run that filed it (the filing recorded that run as this task's creator). Only that
     -- one run's input counts, so an older owner message cannot be replayed; the third parameter keeps the decision tool to this run.
     select n.sender, n.body->>'body', n.at from core.attempts at
       join core.tasks t on t.workspace_id = at.workspace_id and t.id = at.task_id
       join core.tasks c on c.workspace_id = t.workspace_id and c.id = t.parent_id
       join core.attempts f on f.workspace_id = t.workspace_id and f.id = t.created_by->>'attempt' and f.task_id = c.id
       join core.work_items fi on fi.workspace_id = f.workspace_id and fi.id = f.work_item
       left join core.sandboxes fs on fs.workspace_id = fi.workspace_id and fs.work_item = fi.id
       join core.inputs n on n.workspace_id = fi.workspace_id and n.agent_id = f.agent_id and n.task_id = f.task_id
         and ((n.revision > fi.from_rev and n.revision <= fi.to_rev) or n.comment_id::text in (select jsonb_array_elements_text(fs.run_state->'read'->'ids')))
     where at.workspace_id = $1 and at.id = $2 and $3::boolean and n.authority = 'owner' and n.body->>'kind' = 'comment'
     union all
     -- The comments this run's computer was handed while it ran (ADR 0024): its work item covers them only once the run ends.
     select n.sender, n.body->>'body', n.at from core.attempts at
       join core.work_items wi on wi.workspace_id = at.workspace_id and wi.id = at.work_item
       join core.sandboxes s on s.workspace_id = wi.workspace_id and s.work_item = wi.id
       join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev
         and n.comment_id::text in (select jsonb_array_elements_text(s.run_state->'read'->'ids'))
     where at.workspace_id = $1 and at.id = $2 and n.authority = 'owner' and n.body->>'kind' = 'comment'
     union all
     select r.payload->'sender', r.payload->>'body', r.at from core.wait_results r
     where r.workspace_id = $1 and r.payload->>'authority' = 'owner'
       and exists (select 1 from core.attempts b join core.attempts at on at.workspace_id = b.workspace_id and at.work_item = b.work_item
                   where b.workspace_id = $1 and at.id = $2 and starts_with(r.wait, b.spawn_key || ':reply:'))`,
    [ref.ws, ref.attempt, inherited],
  );
  const want = plain(quote);
  let latest: Date | undefined;
  for (const r of rows) {
    const from = Actor.safeParse(r.sender);
    const owner = from.success && ownerSaid(from.data);
    const text = typeof r.text === "string" ? r.text : "";
    if (!owner || /<!--\s*aidenhq-/.test(text) || /^\[\w+\] Forwarded from /m.test(text)) continue;
    if (!items(prose(text)).some((part) => said(plain(part), want))) continue;
    const at = r.at instanceof Date ? r.at : new Date(String(r.at));
    if (Number.isNaN(at.getTime())) continue;
    if (!latest || at > latest) latest = at;
  }
  return latest;
}

/** The core tools' rows; the loader writes them like any connection's tools. */
const CORE_TOOLS = [
  { tool: "change_settings", access: "write", needsOwner: false, description: `Change settings, agents, grants, schedules or modules where the change widens no authority. Applies at once with Undo. A module's value \`{ "on": false }\` turns it off and keeps its source. A schedule's \`cron\` is a five-field cron line (minute hour day month weekday): write it from the owner's words. To pause a schedule, send ${EXAMPLE_JSON} with the schedule's full id and its \`paused_rev\` from fleet_status as \`base\`.`, inputSchema: changesSchema },
  {
    tool: "change_authority",
    access: "destructive",
    // Any agent may ask, whoever started its task: the AI reviewer reads every change, and the owner decides what is the owner's.
    needsOwner: false,
    description: "Change settings that widen authority (turn a module on, re-enable an agent, unpause a schedule, add tools to a grant, the timezone, an owner setting). The AI reviewer reads it, and the owner decides what is the owner's.",
    inputSchema: changesSchema,
  },
  {
    tool: "self_change",
    access: "write",
    // An agent's own rules come from its own work and the owner's words, never from the call's sender: nothing here widens authority.
    needsOwner: false,
    description:
      `Change yourself: \`changes\` is [{ kind: "rules", text }], the whole file of your own stored content only (an agent from a module: the contents under \`${COMPILER_SECTIONS.storedRules}\`, not its \`${COMPILER_SECTIONS.moduleHandbook}\` or the shared sections, at most 20,000 characters; an agent of your own making: the contents under \`${COMPILER_SECTIONS.storedHandbook}\`, at most 120,000), and \`why\` one line naming the evidence. Never copy compiler-appended sections (shared sections, Owner decisions and memory) into the payload. It applies at once with Undo. A change to another agent is not a change this tool takes; skills, skill lists and routines are code.library_change.`,
    inputSchema: {
      type: "object",
      required: ["changes", "why"],
      properties: {
        changes: { type: "array", minItems: 1, maxItems: 1, items: { type: "object", required: ["kind", "text"], properties: { kind: { type: "string", enum: ["rules"] }, agent: { type: "string", description: "your own key, or leave out" }, text: { type: "string" } } } },
        why: { type: "string" },
        quote: { type: "string", description: "only to change rules the owner set: their own words asking for it, copied exactly, naming you" },
      },
    },
  },
  {
    tool: "record_decision",
    // A plain revision with Undo, like any settings change: the code check that the owner said it (`ownerSaid`) is its gate, so
    // the chat records it at once.
    access: "write",
    needsOwner: false,
    description: "Record one standing owner decision in the owner profile, in the owner's own words: `decision` is copied exactly from their own message this run answers (or their answer to your question), one line; the core adds today's date. `replaces` names the line it supersedes. Applies at once with Undo.",
    inputSchema: { type: "object", required: ["decision"], properties: { decision: { type: "string", description: "the owner's own words, copied exactly" }, replaces: { type: "string" } } },
  },
] as const;

/** The core tools' rows (written at each start, so a changed row is current). */
export const coreToolRows = (): ToolRow[] =>
  CORE_TOOLS.map((t) => ({ connection: CORE_CONNECTION, tool: t.tool, access: t.access, needsOwner: t.needsOwner, description: t.description, schema: t.inputSchema, fenced: false, review: "ai", sends: { none: "settings revision; recorded with Undo" } }));

/** The changes with each agent the caller named by its key read to its id (one that does not exist is refused by name), and a module switched by `{ on }` alone keeping the source it runs from. */
async function withAgentIds(tx: Tx, ws: WorkspaceId, args: z.infer<typeof ChangesIn>): Promise<Changes | Refusal> {
  const changes: Changes["changes"] = [];
  for (const c of args.changes) {
    if (c.subject.kind !== "agent" && c.subject.kind !== "grant") {
      const v = c.subject.kind === "module" ? ModuleValue.safeParse(c.value).data : undefined;
      const source = v && !v.source && c.subject.kind === "module" ? (await tx.query("select source from core.modules where workspace_id = $1 and name = $2", [ws, c.subject.module])).rows[0]?.source : undefined;
      changes.push({ ...c, subject: c.subject, ...(v && source ? { value: { ...v, source } } : {}) });
      continue;
    }
    const named = c.subject.agent;
    const ids = z.array(z.object({ id: z.string() })).parse((await tx.query("select id::text from core.agents where workspace_id = $1 and (key = $2 or id::text = lower($2))", [ws, named])).rows);
    if (ids.length !== 1) return refuse("unknown_agent", `${ids.length ? "more than one agent answers to" : "no agent"} ${named.slice(0, 100)}: name an agent by the key team or fleet_catalog lists`);
    changes.push({ ...c, subject: Subject.parse({ ...c.subject, agent: ids[0]?.id }) });
  }
  return { changes, ...(args.quote !== undefined ? { quote: args.quote } : {}) };
}

export function coreTools(store: Store, ports: SettingsPorts, now: () => Date) {
  // record_decision: the profile with the one line merged, as a save of owner_profile at the revision read now.
  async function decision(tx: Tx, ref: AttemptRef, args: unknown): Promise<Changes | Refusal> {
    const ws = ref.ws;
    const d = DecisionIn.safeParse(args);
    if (!d.success) return refuse("bad_args", "pass { decision, replaces? }: decision is one line");
    const words = d.data.decision.trim();
    if ((await ownerSaidAt(tx, ref, words)) === undefined)
      return refuse("not_owner_words", `\`decision\` must be the owner's own words, copied exactly from their own message this run answers (whole sentences of it, or the whole message); record a decision only when the owner states it`);
    const ctx = ctxOf(ws, ports, now());
    const [row] = await read(tx, ws, [{ kind: "setting", key: "owner_profile" }], ctx);
    // The line is what the owner said, never an agent's reading of it, dated by the core.
    const next = withDecision(z.string().catch("").parse(row?.value), `${words.trim()} (${now().toISOString().slice(0, 10)})`, d.data.replaces);
    if (typeof next !== "string") return next;
    return { changes: [{ subject: { kind: "setting", key: "owner_profile" }, value: next, base: row?.rev ?? 0 }] };
  }

  // self_change: the caller's own rules as a save of its agent field at the revision read now (instance rules for a module's agent,
  // the whole handbook for one made by hand).
  async function selfChange(tx: Tx, ref: AttemptRef, args: unknown): Promise<Changes | Refusal> {
    const a = SelfIn.safeParse(args);
    if (!a.success) return refuse("bad_args", "pass { changes: [{ kind: \"rules\", text }], why }");
    const change = a.data.changes[0];
    const me = z
      .object({ key: z.string(), module: z.string().nullable(), handbook: z.string() })
      .parse((await tx.query("select key, module, handbook from core.agents where workspace_id = $1 and id = $2", [ref.ws, ref.agent])).rows[0]);
    if (change?.agent !== undefined && change.agent !== "" && change.agent !== me.key) return refuse("not_yourself", `self_change changes only yourself (${me.key}), not ${change.agent.slice(0, 60)}`);
    const field = me.module === null ? ("handbook" as const) : ("rules" as const);
    const ownLabel = field === "rules" ? COMPILER_SECTIONS.storedRules : COMPILER_SECTIONS.storedHandbook;
    const text = stripOwnLabel(change?.text ?? "", ownLabel);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return refuse("bad_args", "text must be without control characters");
    if (field === "handbook" && (!text.trim() || /^---\s*\n/.test(text))) return refuse("bad_args", "a handbook is plain Markdown with no frontmatter, and not empty");
    if (field === "rules" && text.length > 20_000) return refuse("bad_args", "text must be at most 20,000 characters");
    const prompts = z
      .array(z.object({ module: z.string(), id: z.string(), text: z.string(), first: z.boolean() }))
      .parse((await tx.query("select module, id, text, first from core.module_prompts where workspace_id = $1", [ref.ws])).rows);
    const catalog: CompilerCatalog = compilerCatalog(prompts, me.module === null ? {} : { moduleHandbook: me.handbook });
    const label = findCompilerLabel(text, catalog);
    if (label) return refuse("bad_args", `send your own stored rules only; the text carries the compiler's ${label.name} label (the compiler adds it at runtime)`);
    const copied = findCompilerSection(text, catalog);
    if (copied) return refuse("bad_args", `send your own stored rules only; the text carries compiler-appended ${copied.name}, never copy it into the payload`);
    const subject = { kind: "agent" as const, agent: ref.agent, field };
    const [row] = await read(tx, ref.ws, [subject], ctxOf(ref.ws, ports, now()));
    // The change is the whole file: a fragment would silently drop the rest of it (the safeguards included). A module agent's blank text is the explicit clear of its instance rules (a clear, not a fragment).
    const was = z.string().nullable().catch(null).parse(row?.value ?? null) ?? "";
    // A file that already ends in a verified copied compiler tail can be cleaned without padding; a legitimate heading never shortens it.
    const cut = compilerSuffixStart(was, catalog);
    const wasOwn = cut === undefined ? was : was.slice(0, cut).trimEnd();
    if (!(field === "rules" && !text.trim()) && text.length * 2 < wasOwn.length)
      return refuse("bad_args", `the text is under half your current ${field === "rules" ? "rules" : "handbook"}'s ${wasOwn.length.toLocaleString("en-US")} characters: a rules change sends the whole file with the one line changed, never only the new section`);
    return { changes: [{ subject, value: field === "rules" && !text.trim() ? null : text, base: row?.rev ?? 0 }], ...(a.data.quote !== undefined ? { quote: a.data.quote } : {}) };
  }

  // Binds `{ rating, actor, effective }` into the args before the digest, so the reviewer and the owner decide this exact
  // change by this exact agent.
  async function prepare(ref: AttemptRef | undefined, c: ToolCall): Promise<{ args: unknown } | Refusal> {
    if (!ref) return refuse("not_allowed", "a settings change is an agent's call");
    const ctx = ctxOf(ref.ws, ports, now());
    const out = await store.tx(async (tx): Promise<{ args: unknown } | Refusal> => {
      const given = c.tool === "record_decision" || c.tool === "self_change" ? undefined : ChangesIn.safeParse(c.args);
      if (given && !given.success) return badShape(given.error);
      const parsed = given?.success ? await withAgentIds(tx, ref.ws, given.data) : c.tool === "record_decision" ? await decision(tx, ref, c.args) : await selfChange(tx, ref, c.args);
      if ("kind" in parsed) return parsed;
      // The quote is read now, in this run's own input (or the input of the run that filed this self-task): the time it
      // matched, bound through the rating, is what the execute step re-reads.
      const quoteAt = c.tool !== "record_decision" && "quote" in parsed && parsed.quote !== undefined ? await ownerSaidAt(tx, ref, parsed.quote, true) : undefined;
      const quote = quoteAt !== undefined && "quote" in parsed ? parsed.quote : undefined;
      const r = await rateFor(tx, ref.ws, c.tool, parsed.changes, ref.agent, quote, quoteAt);
      if ("kind" in r) return r;
      // A recorded decision's change is the whole profile with one line merged: the line is what it says.
      const line = c.tool === "record_decision" ? DecisionIn.safeParse(c.args).data : undefined;
      const says = line === undefined ? await sayChange(tx, ref.ws, Effective.parse(r.effective), ctx.catalog, quote) : { title: "Record this decision of yours?", rows: [{ label: "Decision", value: line.decision.trim(), whole: true }, ...(line.replaces ? [{ label: "In place of", value: line.replaces, whole: true }] : [])] };
      return { args: { changes: parsed.changes, bound: { rating: r.rating, actor: ref.agent, effective: r.effective, ownerAsked: quote !== undefined, ...(quote ? { quote } : {}), says } } };
    });
    if ("kind" in out) return out;
    const changes = Prepared.parse(out.args).changes;
    const bad = await validateSettings(ref.ws, changes, ctx);
    if (bad) return bad;
    // A base that is not the subject's revision now is refused here, before the reviewer reads the change (every other refusal
    // that would apply comes first): the answer names each such subject's current revision and value, and the same locks `save`
    // compares under decide it again when the change applies.
    if (takesBase(c.tool)) {
      const stale = await store.tx((tx) => staleOf(tx, ref.ws, changes, ctx));
      if (stale.length) return refuse("stale_base", stale.map((s) => s.text).join("; "));
    }
    return out;
  }

  // What each change's base no longer matches: the subject's current revision and value, in words.
  async function staleOf(tx: Tx, ws: WorkspaceId, changes: Changes["changes"], ctx: KindCtx, resetAware = false): Promise<Stale[]> {
    // Compare the value the save would store (grant tools sort, repository settings canonicalise), not the caller's spelling.
    const parsed = parseChanges(changes, ctx);
    const wanted = "kind" in parsed ? changes : parsed.changes;
    const now = new Map((await read(tx, ws, wanted.map((x) => x.subject), ctx)).map((r) => [r.key, r]));
    const overrides =
      resetAware && changes.some((x) => x.value === null)
        ? new Map(
            z
              .object({ subject_key: z.string(), overridden: z.boolean() })
              .array()
              .parse((await tx.query("select subject_key, overridden from core.subject_revs where workspace_id = $1 and subject_key = any($2)", [ws, changes.map((x) => subjectKey(x.subject))])).rows)
              .map((r) => [r.subject_key, r.overridden]),
          )
        : undefined;
    return wanted.flatMap((x) => {
      const key = subjectKey(x.subject);
      const r = now.get(key);
      if (!r || r.rev === x.base) return [];
      const same = x.value === null ? resetAware && resetAlready(r, !(overrides?.get(key) ?? false)) : canonicalJson(r.value ?? null) === canonicalJson(x.value);
      return [staleWords(r.key, x.base, r, same)];
    });
  }

  // The rating rules per tool: change_settings only for plain changes; record_decision only for the owner profile.
  async function rateFor(tx: Tx, ws: WorkspaceId, tool: string, changes: Changes["changes"], agent: AgentId, quote: string | undefined, quoteAt?: Date) {
    const ctx = ctxOf(ws, ports, now());
    // The profile's writer tool: plain, bound to the exact text and revision it merged into.
    if (tool === "record_decision") return { rating: "plain" as const, effective: changes };
    const r = await rate(tx, ws, changes, ctx, agent);
    if ("kind" in r) return r;
    if (tool === "self_change" && r.rating !== "plain") return refuse("not_plain", "self_change takes only a change to your own rules");
    const unpausable = await pausesUnpausable(tx, ws, r.effective);
    if (unpausable) return unpausable;
    const foreign = await foreignResume(tx, ws, agent, r.effective);
    if (foreign) return foreign;
    // An owner-only change reaches the owner's own approval card as it is; the others wait on the owner's words.
    const theirs = r.rating === "owner_only" ? undefined : await ownerSet(tx, ws, r.effective, quote === undefined ? undefined : (key, at) => names(tx, ws, key, ctx).then((ns) => namesIn(quote, ns) && (quoteAt === undefined || at.getTime() <= quoteAt.getTime())));
    if (theirs) return theirs;
    if (tool === "change_settings" && r.rating !== "plain") return refuse("needs_change_authority", `this change rates ${r.rating}: use core.change_authority, which the AI reviewer reads${r.rating === "owner_only" ? " and the owner decides" : ""} (a chat is not offered it: file the change as your own task with task_create, assignee "me", and make it there, carrying the owner's \`quote\` exactly)`);
    return r;
  }

  // An agent's settings change never pauses the chief of staff (the agent holding core.fleet_control) or
  // the fleet's settler, however it is filed: the owner's own save is not this path. Read under the same locks at prepare and execute.
  async function pausesUnpausable(tx: Tx, ws: WorkspaceId, effective: { key: string; before: unknown; after: unknown }[]): Promise<Refusal | undefined> {
    for (const e of effective) {
      // The chief's role is its grant, so an agent never drops it.
      const g = new RegExp(`^grant:[^:]+:${CORE_CONNECTION}$`).test(e.key);
      if (g && Array.isArray(e.before) && e.before.includes("fleet_control") && !(Array.isArray(e.after) && e.after.includes("fleet_control")))
        return refuse("never_paused", "the chief of staff keeps core.fleet_control: only the owner changes it");
      const m = /^agent:([^:]+):enabled$/.exec(e.key);
      if (!m || e.after !== false) continue;
      const { rows } = await tx.query(
        "select 1 from core.agents a where a.workspace_id = $1 and a.id::text = $2 and (a.settler or exists (select 1 from core.grants g where g.workspace_id = a.workspace_id and g.agent_id = a.id and g.connection = $3 and g.tool = 'fleet_control'))",
        [ws, m[1], CORE_CONNECTION],
      );
      if (rows.length) return refuse("never_paused", "the chief of staff and the fleet's settler are never paused by an agent: only the owner pauses them");
    }
    return undefined;
  }

  // The fleet's settler resumes only a pause it made itself: a schedule or an agent it finds paused by anyone else (the owner, another agent,
  // a seed) stays paused. Read under the subject locks the rating took, so the same check holds at prepare and again at execute.
  async function foreignResume(tx: Tx, ws: WorkspaceId, agent: AgentId, effective: { key: string; before: unknown; after: unknown }[]): Promise<Refusal | undefined> {
    const settles = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, agent]);
    if (!settles.rowCount) return undefined;
    for (const e of effective) {
      const paused = /^schedule:[^:]+:paused$/.test(e.key) ? e.before === true && e.after === false : /^agent:[^:]+:enabled$/.test(e.key) ? e.before === false && e.after === true : false;
      if (!paused) continue;
      const last = await lastRevision(tx, ws, e.key);
      if (!last.success || last.data.by.kind !== "agent" || last.data.by.agent !== agent || last.data.after !== e.before)
        return refuse("not_your_pause", `${e.key} was not paused by you: you resume only your own pauses; resuming another's is the owner's`);
    }
    return undefined;
  }

  async function claimantRefusal(tx: Tx, ws: WorkspaceId, attempt: string, tool: string): Promise<string | undefined> {
    const a = Claimant.safeParse((await tx.query("select agent_id, task_id, fence, authority from core.attempts where workspace_id = $1 and id = $2", [ws, attempt])).rows[0]);
    if (!a.success) return "stale_authority: no attempt claims this write";
    const ref: AttemptRef = { ws, agent: a.data.agent_id, task: a.data.task_id, attempt: z.string().min(1).brand<"AttemptId">().parse(attempt), fence: a.data.fence, authority: a.data.authority };
    if (!(await holds(tx, ref))) return "stale_authority: the attempt no longer holds its task";
    const g = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4 for share", [ws, ref.agent, CORE_CONNECTION, tool]);
    return g.rowCount ? undefined : `not_granted: the agent no longer holds core.${tool}`;
  }

  const ports$: ToolPorts = {
    prepare,
    read: async () => ({ kind: "refused", code: "not_a_read", why: "the core connection has no read tools" }),
  };

  const WriteRow = z.object({ workspace_id: z.string(), agent_id: AgentId.nullable(), attempt_id: z.string().nullable(), claimed_by: z.string().nullable(), authority: Authority });
const Claimant = z.object({ agent_id: AgentId, task_id: z.uuid().brand<"TaskId">(), fence: z.number(), authority: Authority });

  // Execute: the stored result for a repeated effect key, else the same rating recomputed under the locks; any difference
  // from what was bound (rating, effective change or agent) refuses, and nothing is saved.
  const executor: Executor = {
    async execute(w) {
      try {
        return await store.tx(async (tx) => {
          const row = WriteRow.parse((await tx.query("select workspace_id, agent_id, attempt_id, claimed_by, authority from core.writes where id = $1", [w.writeId])).rows[0]);
          const ws = z.uuid().brand<"WorkspaceId">().parse(row.workspace_id);
          const had = await tx.query("select id from core.revisions where workspace_id = $1 and effect_key = $2", [ws, w.effectKey]);
          if (had.rows[0]) return { outcome: "delivered" as const, result: { revision: z.string().parse(had.rows[0].id) } };
          const args = Prepared.parse(w.args);
          if (!row.agent_id || !row.attempt_id || row.agent_id !== args.bound.actor) return { outcome: "failed" as const, error: "rating_changed: this change was bound to another agent" };
          // The subject counters first (rateFor locks them), then the claimant's task and grant: the order a save takes.
          const now$ = await rateFor(tx, ws, w.tool, args.changes, row.agent_id, args.bound.ownerAsked ? args.bound.quote : undefined);
          // The claimant still holds its task and the tool's grant, checked in the transaction that saves.
          const bad = await claimantRefusal(tx, ws, row.claimed_by ?? row.attempt_id, w.tool);
          if (bad) return { outcome: "failed" as const, error: bad };
          if ("kind" in now$) return { outcome: "failed" as const, error: `${now$.code}: ${now$.why}` };
          if (now$.rating !== args.bound.rating || canonicalJson(now$.effective) !== canonicalJson(args.bound.effective)) {
            // A subject that moved on since the caller read it is the likelier cause: say so, with what to send.
            const moved = await staleOf(tx, ws, args.changes, ctxOf(ws, ports, now()), true);
            if (moved.length) return { outcome: "failed" as const, ...staleError(moved, takesBase(w.tool)) };
            return { outcome: "failed" as const, error: `rating_changed: ${args.changes.map((ch) => JSON.stringify(ch.subject)).join(", ")} changed since it was reviewed (now ${now$.rating}): file the change again` };
          }
          const saved = await save(
            tx,
            ws,
            { changes: args.changes, by: { kind: "agent", agent: row.agent_id, attempt: z.string().min(1).brand<"AttemptId">().parse(row.attempt_id) }, authority: row.authority, via: "agent", effectKey: w.effectKey },
            ctxOf(ws, ports, now()),
          );
          if ("kind" in saved) {
            if (saved.code === "stale_base") {
              const moved = await staleOf(tx, ws, args.changes, ctxOf(ws, ports, now()), true);
              if (moved.length) {
                const failure = staleError(moved, takesBase(w.tool));
                throw new SaveFailed(failure.error, failure.retryable === true);
              }
            }
            throw new SaveFailed(`${saved.code}: ${saved.why}`, false);
          }
          return { outcome: "delivered" as const, result: saved };
        });
      } catch (err) {
        if (err instanceof SaveFailed) return { outcome: "failed", error: err.message, ...(err.retryable ? { retryable: true as const } : {}) };
        throw err;
      }
    },
    // A revision under the effect key is the proof: delivery is never unknown.
    async status(w) {
      const { rowCount } = await store.pool.query("select 1 from core.revisions where effect_key = $1", [w.effectKey]);
      return rowCount ? "delivered" : "failed";
    },
  };
  return { ports: ports$, executor };
}

// A refused save after the locks rolls its transaction back (the placeholder counters included) and fails the write.
class SaveFailed extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

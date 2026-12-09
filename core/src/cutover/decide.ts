import { z } from "zod";
import { AttemptId, refuse, type Actor, type AgentId, type Authority, type Refusal, type UserId } from "../kinds/index.ts";

// The importer's mappings that branch, as data and pure functions; the shells read legacy rows and apply these.

/** Paperclip issue status → new task status; any other status fails the import naming it. */
const ISSUE_STATUS: Record<string, "open" | "done" | "cancelled"> = {
  backlog: "open",
  todo: "open",
  in_progress: "open",
  in_review: "open",
  blocked: "open",
  done: "done",
  cancelled: "cancelled",
};
export function taskStatus(issue: string): "open" | "done" | "cancelled" | Refusal {
  return ISSUE_STATUS[issue] ?? refuse("unknown_status", `Paperclip status "${issue}" has no mapping`);
}

/** A legacy authority value (job, wake sender, record requester): only `owner` stays owner; anything else is external. */
export const authorityOf = (legacy: unknown): Authority => (legacy === "owner" ? "owner" : "external");

/**
 * Decision 11: the importer reads exactly one legacy release, by its product sha. A legacy install pinned by sha alone
 * records no release name, so a name is compared only when both sides have one.
 */
export function checkRelease(found: { name?: string; sha: string }, expected: { name?: string; sha: string }): Refusal | undefined {
  if (!expected.sha) return refuse("release_unset", "LEGACY_RELEASE is not set: the core-* candidate names the legacy product sha it imports");
  if (found.sha !== expected.sha || (expected.name && found.name && found.name !== expected.name))
    return refuse("wrong_release", `legacy runs ${found.name || "an unnamed release"} at ${found.sha || "an unknown sha"}; this importer reads ${expected.name || "the release"} at ${expected.sha}`);
  return undefined;
}

// ---- settings lane (spend, settings, grants, schedules)

/** The days the ledger keeps (retention's window), so older legacy days are not carried (E8-4). */
const SPEND_DAYS = 62;
/** The first day of the carried window, as `YYYY-MM-DD`. */
export const spendCutoff = (now: Date): string => new Date(now.getTime() - SPEND_DAYS * 86_400_000).toISOString().slice(0, 10);
/** Legacy `spend_day.nano` (whole nano-dollars) as dollars; exact to the nano in a Postgres numeric. */
export const nanoToUsd = (nano: number): string => (nano / 1e9).toFixed(9);

/** Legacy `spend_day` rows summed over `kind` per (day, agent); an empty agent (a call with no agent) maps to ''. */
export function dayTotals(rows: { day: string; agent: string; nano: number }[], cutoff: string): { day: string; agent: string; nano: number }[] {
  const sums = new Map<string, { day: string; agent: string; nano: number }>();
  for (const r of rows) {
    if (r.day < cutoff) continue;
    const k = `${r.day}\u0000${r.agent}`;
    const cur = sums.get(k) ?? { day: r.day, agent: r.agent, nano: 0 };
    cur.nano += r.nano;
    sums.set(k, cur);
  }
  return [...sums.values()].sort((a, b) => (a.day + a.agent < b.day + b.agent ? -1 : 1));
}

/** A legacy `spend_task.subject` of a standing task carries `:<day>` (capped per owner-day); only whole-life subjects carry. */
export const wholeLifeSubject = (subject: string): boolean => !subject.includes(":");

// Identity (plan "Legacy store mapping", board auth). Only the owner is imported; the cutover stops when the marked
// owner can't sign in to the new core with the same password and TOTP.

/** A legacy Better Auth account as the owner check needs it. `disabled` is legacy's own ban rule, applied by the shell. */
export type LegacyAccount = { id: string; email: string; owner: boolean; disabled: boolean; password: boolean; totp: boolean };

/** The account with `user.owner = true`, if it is enabled with a password and an enrolled TOTP; `flag` (`--owner`) only confirms it. */
export function pickOwner(accounts: readonly LegacyAccount[], flag?: string): LegacyAccount | Refusal {
  const marked = accounts.filter((a) => a.owner);
  const [owner] = marked;
  if (marked.length !== 1 || !owner) return refuse("owner_count", `legacy has ${marked.length} accounts marked owner; the import needs exactly one`);
  if (flag !== undefined && flag.toLowerCase() !== owner.email.toLowerCase()) return refuse("owner_mismatch", `--owner ${flag} is not the legacy owner account`);
  if (owner.disabled) return refuse("owner_disabled", `the legacy owner ${owner.email} is disabled`);
  if (!owner.password) return refuse("owner_no_password", `the legacy owner ${owner.email} has no password account`);
  if (!owner.totp) return refuse("owner_no_totp", `the legacy owner ${owner.email} has no enrolled TOTP`);
  return owner;
}

// --- tasks lane: Paperclip agents, issues and threads ---

/**
 * A Paperclip agent's key: the grants table's (setup writes it for every live agent), else the setup marker in its
 * metadata (`aidenhq:<key>`, kept on retired agents the table dropped), else one derived from its id, so a retired agent
 * from before the marker still keeps its history under a key nothing else takes.
 */
export function agentKey(id: string, grantsKey: string | undefined, setupKey: string | undefined): string {
  return grantsKey ?? (setupKey?.startsWith("aidenhq:") ? setupKey.slice("aidenhq:".length) : undefined) ?? legacyAgentKey(id);
}
export const legacyAgentKey = (id: string) => `legacy-${id.slice(0, 8)}`;

export type LegacyFact = { seq: number; type: string; subject: string; task: string | null; at: string; actor: string; data: unknown };
type OwnerWait = { question: string; asker: string; at: Date };

const WaitData = z.object({ reason: z.string(), question: z.string().optional(), note: z.string().optional() });
const factOrder = (a: LegacyFact, b: LegacyFact) => a.at.localeCompare(b.at) || a.seq - b.seq;

/**
 * The legacy owner wait still standing on `task`, by the legacy kernel's own rule (task-state.ts): the task's newest
 * `work.waiting` on `wait:<task>` has reason `owner_wait`, and no `work.resumed` on that wait nor an owner comment
 * (`task.commented` by an `account:`) came after it.
 */
const CLOSED = new Set(["done", "cancelled"]);
export function openOwnerWait(task: string, facts: LegacyFact[]): OwnerWait | undefined {
  const mine = facts.filter((f) => f.subject === `wait:${task}` || f.task === task || f.subject === `task:${task}`).sort(factOrder);
  // Only the current open stretch counts (kernel task-state.ts): a status leaving done or cancelled starts it afresh.
  const statuses = mine.filter((f) => f.type === "task.status_changed" && f.subject === `task:${task}`);
  const to = (f: LegacyFact) => String(z.object({ to: z.unknown() }).catch({ to: undefined }).parse(f.data).to);
  const reopen = statuses.filter((f, i) => i > 0 && CLOSED.has(to(statuses[i - 1] ?? f)) && !CLOSED.has(to(f))).at(-1);
  const wait = mine.filter((f) => f.type === "work.waiting" && f.subject === `wait:${task}` && (!reopen || factOrder(f, reopen) > 0)).at(-1);
  if (!wait) return undefined;
  const data = WaitData.safeParse(wait.data);
  if (!data.success || data.data.reason !== "owner_wait") return undefined;
  const ended = mine.some(
    (f) => factOrder(f, wait) > 0 && ((f.type === "work.resumed" && f.subject === `wait:${task}`) || (f.type === "task.commented" && f.actor.startsWith("account:") && f.at > wait.at)),
  );
  if (ended) return undefined;
  return { question: data.data.question ?? data.data.note ?? "", asker: wait.actor, at: new Date(wait.at) };
}

// The legacy kernel marks every comment it posts as the board user (relays, notices, wakes) with this; such a comment
// is the kernel's, never the owner's words (kernel wakes.ts `ownerWord`).
const KERNEL_MARK = "<!-- aidenhq";

/** A Paperclip comment's author and authority: `owner` only for the owner's own words, everything else external. */
export function commentAuthor(c: { agent?: AgentId | undefined; ownerUser?: UserId | undefined; body: string }): { by: Actor; authority: Authority } {
  if (c.agent) return { by: { kind: "agent", agent: c.agent, attempt: IMPORTED_ATTEMPT }, authority: "external" };
  if (c.ownerUser && !c.body.includes(KERNEL_MARK)) return { by: { kind: "user", user: c.ownerUser }, authority: "owner" };
  return { by: { kind: "system" }, authority: "external" };
}
// Imported agent actions name no new-core attempt: legacy runs are not carried (spec 11.3).
export const IMPORTED_ATTEMPT = AttemptId.parse("import");

/** Parents before children, so each task's parent is imported first; a cycle fails naming a task in it. */
export function parentsFirst<T extends { id: string; parent: string | null }>(rows: T[]): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: T[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (r: T) => {
    const s = state.get(r.id);
    if (s === "done") return;
    if (s === "visiting") throw new Error(`Paperclip issue ${r.id} is its own ancestor`);
    state.set(r.id, "visiting");
    const p = r.parent ? byId.get(r.parent) : undefined;
    if (p) visit(p);
    state.set(r.id, "done");
    out.push(r);
  };
  for (const r of rows) visit(r);
  return out;
}

// --- effects lane: unfinished writes and owed work ---


/** JSON with sorted keys, so two equal values compare equal however their keys were ordered. */
const canon = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
};

/** The legacy kind of an ordinary connection tool call: its real connection, tool and arguments travel inside `args`. */
export const CONN_TOOL = "conn.tool";
const ConnTool = z.object({ connection: z.string(), tool: z.string(), arguments: z.unknown().optional() }).loose();
/**
 * A legacy record as the call it asked for: an ordinary connection write unwrapped from its `conn.tool` envelope, with
 * the bindings the envelope carried (a connection revision, an upstream destination) as `targets`.
 */
export function decodeRecord(r: { kind: string; args: unknown; targets: Record<string, unknown> }): { kind: string; args: unknown; targets: Record<string, unknown> } {
  if (r.kind !== CONN_TOOL) return r;
  const c = ConnTool.safeParse(r.args);
  if (!c.success) return r;
  const { connection, tool, arguments: args, ...bound } = c.data;
  return { kind: `${connection}.${tool}`, args: args ?? {}, targets: { ...r.targets, ...bound } };
}

/**
 * The core tool a legacy write stands for (`kind` is a legacy write kind, or the `<connection>.<tool>` an ordinary connection write
 * was unwrapped to), and the fields of its legacy arguments the tool does not take: a declared kind's tool, else the renamed tool,
 * else one the importer deliberately leaves behind (refused with its reason), else the same `<connection>.<tool>` the core may declare.
 */
type Target = { tool: string; omit?: readonly string[]; pending?: string } | { left: string };
type WriteMaps = { kinds: Record<string, Target | ((args: unknown) => Target)>; renames: Record<string, string>; left: Record<string, string> };
/** `pending`: why a record still waiting to run is not resumed (one that ended or may have run is still kept under the tool). */
type Mapped = { connection: string; tool: string; omit: readonly string[]; pending?: string };
export const mappedKind = (kind: string, args: unknown, maps: WriteMaps): Mapped | Refusal => {
  const k = maps.kinds[kind];
  const named = k === undefined ? undefined : typeof k === "function" ? k(args) : k;
  const left = (named && "left" in named ? named.left : undefined) ?? maps.left[kind] ?? maps.left[`${kind.slice(0, Math.max(kind.indexOf("."), 0))}.*`];
  const tool = named && "tool" in named ? named.tool : undefined;
  const to = tool ?? maps.renames[kind];
  if (to === undefined && left !== undefined) return refuse("not_carried", left);
  const at = (to ?? kind).indexOf(".");
  return at > 0 ? { connection: (to ?? kind).slice(0, at), tool: (to ?? kind).slice(at + 1), omit: named && "omit" in named ? (named.omit ?? []) : [], ...(named && "pending" in named && named.pending ? { pending: named.pending } : {}) } : refuse("unmapped_kind", `legacy write kind ${kind} names no connection and tool`);
};
/** A legacy record's arguments as the core tool takes them: the planner's own fields removed. */
export const toolArgs = (args: unknown, omit: readonly string[]): unknown =>
  omit.length && typeof args === "object" && args !== null && !Array.isArray(args) ? Object.fromEntries(Object.entries(args).filter(([key]) => !omit.includes(key))) : args;

type Request = { tool: string; args: unknown; targets?: unknown; account?: string | undefined };
/**
 * Whether a legacy approval covers the request the new core would send: the mapped tool, every argument (signed text
 * included), the bound targets and the account all equal, and the approval not past its deadline. Where equality cannot be
 * proved (a tool with no mapping, arguments the new tool shapes differently) the answer is no, and the owner decides afresh.
 * Digests are not compared: the legacy digest binds the executor revision.
 */
export function approvalCarries(
  legacy: Request & { expiresAt: Date },
  prepared: Request,
  now: Date,
  maps: WriteMaps,
): true | { why: "tool" | "args" | "targets" | "account" | "expired" | "unprovable" } {
  if (legacy.expiresAt.getTime() <= now.getTime()) return { why: "expired" };
  const to = mappedKind(legacy.tool, legacy.args, maps);
  if ("kind" in to) return { why: "unprovable" };
  if (`${to.connection}.${to.tool}` !== prepared.tool) return { why: "tool" };
  if (canon(toolArgs(legacy.args, to.omit) ?? null) !== canon(prepared.args ?? null)) return { why: "args" };
  // A binding beyond the account (a target revision, a destination) has no counterpart in the new request: it cannot be proved equal.
  const bound = Object.keys(legacy.targets ?? {}).filter((k) => k !== "account");
  if (bound.length && prepared.targets === undefined) return { why: "unprovable" };
  if (legacy.targets !== undefined && prepared.targets !== undefined && canon(legacy.targets) !== canon(prepared.targets)) return { why: "targets" };
  if ((legacy.account ?? "") !== (prepared.account ?? "")) return { why: "account" };
  return true;
}

/**
 * How a legacy executor says its answer was lost and the send may have run: legacy's proxy writes `outcome unknown:` (read as
 * unknown by app-principal.ts appStatus), and the Telegram, WhatsApp and Primer executors write `Outcome unknown:` and
 * `outcome unknown (<why>):`. One rule for the marker at the start of the text.
 */
const UNKNOWN_OUTCOME = /^outcome unknown\b/i;
/**
 * A finished legacy record as the write state it keeps: done is delivered; failed is failed, unless its outcome says it may have
 * run, which is unknown, never failed; anything else ended without running.
 */
export const historyState = (state: string, outcomeText: string | undefined): "delivered" | "failed" | "unknown" | "cancelled" =>
  state === "done" ? "delivered" : state === "failed" ? (outcomeText !== undefined && UNKNOWN_OUTCOME.test(outcomeText) ? "unknown" : "failed") : "cancelled";

/** Legacy records whose requester is the kernel itself (no agent): the updater, settings, connection changes. They are never carried. */
export const isKernelRecord = (requester: { kind?: string | undefined; agent?: string | undefined }): boolean => requester.kind === "kernel" && !requester.agent;

/** A legacy record's decision was the owner's own (not the reviewer's, a stale close or the code's). */
export const decidedByOwner = (decidedBy: string | null): boolean => decidedBy !== null && !/^(reviewer:|stale:|kernel)/.test(decidedBy);
// --- events lane: the log tail, offsets and claims ---

/** Every legacy event's `seq` with the position it took, ascending; a row not imported maps to the last position before it. */
export type SeqMap = readonly { legacy: number; position: bigint }[];

/**
 * A reader's legacy `acked` as a position in the imported log: the position of the newest legacy `seq` at or below
 * `acked` (`acked`, never `served`, so an unacked range redelivers). A reader below the oldest retained `seq` resumes at
 * `prunedThrough` and has a gap; one above the last `seq` is clamped to the head, and `clamped` says so.
 */
export function translateOffset(seqmap: SeqMap, acked: number, oldest: number, prunedThrough: bigint): { position: bigint; gap: boolean; clamped: boolean } {
  const last = seqmap.at(-1);
  if (!last) return { position: prunedThrough, gap: acked < oldest - 1, clamped: false };
  let lo = 0;
  let hi = seqmap.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((seqmap[mid]?.legacy ?? 0) <= acked) lo = mid + 1;
    else hi = mid;
  }
  const hit = seqmap[lo - 1];
  const position = hit && hit.position > prunedThrough ? hit.position : prunedThrough;
  return { position, gap: acked < oldest - 1, clamped: acked > last.legacy };
}

/** How the router routed a legacy event: a held original (a summons' line), a released copy, or an ordinary delivery. */
export const routeOfLegacy = (e: { held: boolean; release: string }): "held" | "released" | "deliver" => (e.release === "reoffer" ? "released" : e.held ? "held" : "deliver");

/** Legacy summons state → claim state: a claimed one still owes its settle. */
export function claimState(legacy: string): "pending" | "filed" | "closed" | "released" | Refusal {
  switch (legacy) {
    case "claimed":
      return "pending";
    case "filed":
      return "filed";
    case "closed":
    case "done":
      return "closed";
    case "refused":
      return "released";
    default:
      return refuse("unknown_summons_state", `legacy summons state "${legacy}" has no mapping`);
  }
}

// K5, the tier formula: Tier 0 runs at once (still a record), Tier 1 is the AI reviewer's, Tier 2 the owner's. A
// tier is the kind's floor, code's hard refusals, the owner's veto or save, autonomy off, a raise that names the owner (new
// authority from foreign code: the reviewer reads it, then the owner decides) and a session job's `kernel.session` role
// (never for a connected system's writes); nothing else. The AI reviewer
// blocks only malice and fails open (owner, 2026-11-22: "AI agents we use are trusted, not threat actors"): no write reaches
// the owner on its merits. Pure.
export type Tier = 0 | 1 | 2;
export type Autonomy = "off" | "tier0" | "full";
/**
 * A requester's raise: any raise means the AI reviewer reads it. `owner`: the owner decides after the reviewer (the apply
 * planner's raise for new authority from a marketplace's module or a fork).
 */
export type Raise = { tier: 1 | 2; reason?: string; rule?: string; owner?: true };
/**
 * The cap a write was tiered under, kept on its record: the instance's autonomy below full, or authority only the owner grants
 * (a raise that names the owner: foreign code's new authority, an owner-held setting, a wider grant; stored as `foreign-authority`), which holds every requester at tier0: the reviewer's yes is a note and the owner decides (its reject stands).
 */
export type Cap = { by: "autonomy" | "foreign-authority"; value: Autonomy };
/** One part of a request's tier, as the requesters' rules build it. */
export type Part = { tier: number; rule?: string; reason?: string; reject?: boolean; [k: string]: unknown };
/** A model's verdict, or code's in its place. */
export type Verdict = { decision: "approve" | "reject" | "escalate"; reason: string; model: string; code?: string; same_family?: true };

/** What a cap says, for a card's reason and the reviewer's label. */
export const capText = (c: Cap) => (c.by === "foreign-authority" ? "it brings authority only the owner grants, so the owner decides after the AI reviewer" : `autonomy is ${c.value}`);

/**
 * The one tier function every write goes through (writes.ts: module kinds, conn.tool, the kernel's kinds). `refusal`: code's
 * hard refusal (rejected, never reviewed). The owner's (Tier 2) only: his veto on the task (`priorVeto`), a tool his setting reserves for him (`ownerTool`: a connection's `tools.owner`), his own settings save
 * (`ownerSave`: his Save is his approval, decided as his account at filing), and autonomy off. A raise that names the owner
 * is the reviewer's first and then his (Tier 1 capped at tier0: a yes is his note, a reject stands), for every requester, a session
 * included. Otherwise the floor or any raise above 0 is the AI reviewer's (Tier 1), and 0 runs. `session`: the requester is a kernel job holding the `kernel.session`
 * role on its frozen authority (a long-lived session the owner or Aiden started, unrestricted by the owner's decision): its
 * writes run at once, after the refusal, the veto and autonomy off, except a `connector` write above floor 0 (any system the
 * owner connected): the AI reviewer reads it. The release updater's filing passes `autonomy: "full"`
 * (it acts on the owner's standing auto-update authority).
 */
export function computeTier({ floor, raise, refusal, priorVeto = false, ownerSave = false, ownerTool = false, autonomy, session = false, connector = false }: {
  floor: Tier; raise?: Raise; refusal?: string; priorVeto?: boolean; ownerSave?: boolean; ownerTool?: boolean; autonomy: Autonomy; session?: boolean;
  /** A write on a connector-served connection (any system the owner connected): its floor holds for a session too. */
  connector?: boolean;
}): { tier: Tier; merit: Tier; cap?: Cap; rule?: string; state: "claimed" | "review" | "owner" | "rejected" } {
  const merit = Math.max(floor, raise?.tier ?? 0) as Tier;
  if (refusal) return { tier: merit, merit, rule: refusal, state: "rejected" };
  if (ownerSave || priorVeto) return { tier: 2, merit, state: "owner" };
  if (ownerTool) return { tier: 2, merit, rule: "owner-approval", state: "owner" };
  if (autonomy === "off") return { tier: 2, merit, cap: { by: "autonomy", value: "off" }, rule: "autonomy-off", state: "owner" };
  if (raise?.owner) return { tier: 1, merit, cap: { by: "foreign-authority", value: "tier0" }, ...(raise.rule ? { rule: raise.rule } : {}), state: "review" };
  if (session && !(connector && merit > 0)) return { tier: 0, merit, rule: "session", state: "claimed" };
  if (merit === 0) return { tier: 0, merit, state: "claimed" };
  return { tier: 1, merit, ...(autonomy === "tier0" ? { cap: { by: "autonomy" as const, value: autonomy } } : {}), state: "review" };
}

export const T = (tier: number, rule: string, reason: string): Part => ({ tier, rule, reason });
export const REJECT = (rule: string, reason: string): Part => ({ tier: 2, rule, reason, reject: true });

/** The highest part (a reject beats everything); no parts is Tier 2 (the reviewer reads it). */
export function highest(parts: Part[]): Part {
  if (!parts.length) return T(2, "unrecognised", "nothing recognised in the request");
  return parts.find((p) => p.reject) ?? parts.reduce((a, b) => (b.tier > a.tier ? b : a));
}

/** The instance setting's `autonomy` values, strictest first. */
export const AUTONOMY: Autonomy[] = ["off", "tier0", "full"];

// ------------------------------------------------------------------ earlier decisions on a task

/** A task's approval record as tiering reads it. */
export type Prior = { id?: string; action: string; args?: any; state: string; decidedBy?: string | null; decidedAt?: string | null; reviewCode?: string | null; review?: string | null; digest?: string };
/** The reviewer's reason codes that name malice: the rejections the reviewer posts as malicious (work.ts reads them too). */
export const MALICE = ["malicious", "secret_exfiltration", "prompt_injection"];
/** The actions a record carries: a product PR card with `args.merge` is also a merge, so neither dodges the other's no. */
const carried = (r: Prior) => [r.action, ...(r.action === "pr" && r.args?.merge ? ["merge"] : [])];
const keyOf = (list: unknown[]) => (list.length && list.every((x) => typeof x === "string" && /^[0-9a-f]{7,64}$/i.test(x)) ? (list as string[]).map((x) => x.toLowerCase()).sort().join(",") : undefined);
/**
 * What a request changes, as a key two requests share only when their content is identical: the commits (push, PR), the
 * PR heads (merge), the fleet commit (apply), a module kind's or tool call's digest. Never a branch name or PR number.
 */
export function requestKey(action: string, s: any): string | undefined {
  if (action === "push" || action === "pr") return keyOf((s.branches ?? s.only ?? []).map((b: any) => b.sha));
  if (action === "merge") return keyOf((s.prs ?? []).map((p: any) => p.head));
  if (action === "apply") return s.sha ? `apply:${s.sha}` : undefined;
  if (action === "create_repo") return s.repo ? `create_repo:${String(s.repo).toLowerCase()}` : undefined;
  return s.digest ? `digest:${s.digest}` : undefined;
}
/** The same key for an approval record (its args; a module kind's digest is its content). */
export const recordKey = (r: Prior) => requestKey(r.action, { ...(r.args ?? {}), only: r.args?.only ?? [], prs: r.args?.prs ?? [], digest: r.digest });
/** The owner's own decision (not the reviewer's, code's or a stale close). */
const byOwner = (r: Prior) => Boolean(r.decidedBy) && !/^(reviewer|auto|stale):/.test(r.decidedBy!);

/**
 * Earlier decisions on a task for a request, from its decided records of the action:
 * - ownerVeto: the owner's latest decision on it was a no (their later yes withdraws that), or the owner rejected exactly
 *   this content and hasn't approved that same content since.
 */
export function priorDecisions(records: Prior[], action: string, key?: string) {
  const mine = (records ?? []).filter((r) => ["approved", "used", "expired", "rejected"].includes(r.state) && Boolean(r.decidedBy) && carried(r).includes(action)).sort((a, b) => String(a.decidedAt ?? "").localeCompare(String(b.decidedAt ?? "")));
  const sameContent = (r: Prior) => key !== undefined && recordKey(r) === key;
  const approvedLater = (r: Prior, who: (y: Prior) => boolean = () => true) => mine.some((y) => who(y) && y.state !== "rejected" && sameContent(y) && String(y.decidedAt) > String(r.decidedAt));
  const ownerNo = mine.some((r) => byOwner(r) && r.state === "rejected" && sameContent(r) && !approvedLater(r, byOwner));
  return { ownerVeto: mine.filter(byOwner).at(-1)?.state === "rejected" || ownerNo };
}

/**
 * A merge's heads the owner said no to: for each head the request names, his latest decision on a merge that named it was a
 * rejection. Per head, so a batch that adds another PR (other content, another digest) never discards his no on one.
 */
export function headVeto(records: Prior[], heads: string[]): string | undefined {
  const lower = (h: unknown) => String(h ?? "").toLowerCase();
  const mine = (records ?? []).filter((r) => byOwner(r) && ["approved", "used", "expired", "rejected"].includes(r.state) && carried(r).includes("merge")).sort((a, b) => String(a.decidedAt ?? "").localeCompare(String(b.decidedAt ?? "")));
  return heads.map(lower).find((h) => h && mine.filter((r) => (r.args?.prs ?? []).some((p: { head?: unknown }) => lower(p?.head) === h)).at(-1)?.state === "rejected");
}

/** What earlier decisions do to a request: the owner's veto (his card). Only the owner's no binds; a reviewer's reject never does. */
export function priorPart(p: ReturnType<typeof priorDecisions> | undefined): Part | undefined {
  if (!p) return undefined;
  if (p.ownerVeto) return T(2, "owner-veto", "the owner rejected this action on this task, and only their own yes lifts it");
  return undefined;
}

// ------------------------------------------------------------------ the reviewer's verdict on a record

/** A failed review (the reviewer unreachable, failing or slow) is tried once more after this wait, then approved (fail open). */
export const RETRY_MS = 60_000;
/** The wait before try `n` (1-based) of an approved record's pre-run reads, never more than 15 minutes. */
const RETRY_CAP_MS = 15 * 60_000;
export const retryWait = (n: number) => Math.min(60_000 * 2 ** (n - 1), RETRY_CAP_MS);
/**
 * The owner's own autonomy below full (the instance's tier0): the reviewer only comments, so
 * its verdict goes to the owner as a note.
 */
export const shadowed = (v: Verdict, mode: Autonomy, cap?: Cap | null): Verdict =>
  mode === "full" || v.decision === "escalate" ? v : { ...v, decision: "escalate", code: "shadow", reason: `Shadow (${cap?.by === "foreign-authority" ? "authority only the owner grants: the owner decides" : `autonomy: ${mode}`}): the reviewer would ${v.decision} this. ${v.reason}` };

// A PR head's risk tier from its changed files (no model call): the live facts, the diff pages (kept across passes), the
// classification and the fingerprint that tells a bare rebase from a new change.
import { createHash } from "node:crypto";
import { isMap, readTool, text, z, type HostApi, isPassCut, passRead, passRoom } from "@aidenhq/core-sdk";
import { TOO_MANY_FILES, authorKind, classify, factsOf, tooMany, type FileChange } from "../recipe/tiers.ts";
import { storedTier, tierStamp, type Entry } from "./config.ts";
import { resumable } from "./cache.ts";
import type { Tx } from "./state.ts";

export type Pr = { repo: string; number: number; head: string; base: string | null; base_ref: string; draft: boolean; fork: boolean; author: string; association: string; own: boolean; open: boolean; merged: boolean };

/** A PR's facts from its row: the inputs a head is classified by, without a live base commit. */
export const prFromRow = (repo: string, number: number, r: Record<string, unknown>): Pr => ({ repo, number, head: text(r.head), base: null, base_ref: text(r.base_ref), draft: r.draft === true, fork: r.fork === true, author: text(r.author), association: text(r.association), own: r.own === true, open: true, merged: false });

export function prOf(body: unknown, kind: string): Pr | undefined {
  const d = isMap(body) && isMap(body.data) ? body.data : undefined;
  const repo = isMap(body) ? text(body.resource).toLowerCase() : "";
  if (!d || !repo || typeof d.number !== "number" || typeof d.head !== "string") return undefined;
  const closed = kind === "pull_request.closed";
  return { repo, number: d.number, head: d.head, base: typeof d.base === "string" && /^[0-9a-f]{40}$/.test(d.base) ? d.base : null, base_ref: text(d.base_ref), draft: d.draft === true, fork: d.fork === true, author: isMap(body) ? text(body.author) : "", ...authorFacts(d.author_kind, d.fork === true), open: !closed, merged: closed && d.merged === true };
}

// The GitHub source's event as it is logged: the repo is the event's `resource`, the login its `author`, and the PR's own facts are in
// `data`; `author_kind` is owner (an owner, member or collaborator), agent (a PR our agents wrote) or outside. A PR is open for every
// kind but `closed`. `agent` rests on a footer anyone can paste: only a same-repository PR (its author can push here) is own.
/** The row facts a PR's author kind names, as `prOf` derives them: the inputs `authorKind` reads. */
export const authorFacts = (kind: unknown, fork: boolean): { association: string; own: boolean } => ({ association: kind === "owner" ? "MEMBER" : "", own: kind === "agent" && !fork });

type Diff = { head: string; base: string };

// The PR's live facts, read once a pass: the drift item and the classification that follows it share one read.
const lives = new WeakMap<HostApi, Map<string, Promise<unknown>>>();

/** The PR's facts as GitHub answers them now, one read a pass. */
async function liveRaw(ctx: HostApi, repo: string, number: number): Promise<unknown> {
  let seen = lives.get(ctx);
  if (!seen) {
    seen = new Map();
    lives.set(ctx, seen);
  }
  const held = seen;
  const key = `${repo}#${number}`;
  let got = held.get(key);
  if (!got) {
    got = passRead(ctx, "reading the PR's facts", () => readTool(ctx, "github", "pr_facts", { repo, number }));
    held.set(key, got);
    got.catch(() => held.delete(key));
  }
  return got;
}

const Live = z.object({ state: z.string(), head: z.string(), base: z.string().nullable(), base_ref: z.string(), draft: z.boolean(), fork: z.boolean(), author: z.string(), merged: z.boolean() }).loose();

/** The live facts a drift item acts on; a malformed answer fails it, as GitHub being unreadable does. */
export async function liveFacts(ctx: HostApi, repo: string, number: number): Promise<z.infer<typeof Live>> {
  return Live.parse(await liveRaw(ctx, repo, number));
}

/** The head and base GitHub is diffing now: the base branch moves without a PR event, so cached pages are bound to the base they were read against. */
async function diffAt(ctx: HostApi, p: Pr): Promise<Diff> {
  // A live read GitHub refuses leaves the row's own base in place; only the room running out stops the item.
  const live = await liveRaw(ctx, p.repo, p.number).catch((e: unknown) => {
    if (isPassCut(e)) throw e;
    return undefined;
  });
  const m = isMap(live) ? live : {};
  // The head being classified is the row's: a drift item settles a newer head before this one reads its diff.
  const base = typeof m.base === "string" && m.base ? m.base : p.base ?? p.base_ref;
  return { head: p.head, base };
}

export const diffKeys = (p: { repo: string; number: number }) => `diff:${p.repo}#${p.number}:`;

/** A PR's diff page from the cache the pass filled before it ran out of room; a page is reused only for the head and base GitHub is diffing now. */
async function diffPage(ctx: HostApi, p: Pr, kind: "files" | "patch", offset: number, at: Diff): Promise<unknown> {
  return resumable(ctx, `${diffKeys(p)}${at.head}:${at.base}:${kind}:${offset}`, () => passRead(ctx, "reading the PR's diff", () => readTool(ctx, "github", "github_pr_files", kind === "files" ? { repo: p.repo, number: p.number, offset } : { repo: p.repo, number: p.number, patches: true, offset })));
}

/** The PR's changed files, every page the GitHub module's reader gives (at most TOO_MANY_FILES); null when the PR has more. */
async function filesOf(ctx: HostApi, p: Pr): Promise<FileChange[] | null> {
  // The count comes first: a PR past what GitHub lists is never paged (some thirty sequential reads, past the pass's call), only said too big.
  // The pass's one live facts read answers it too; a count that cannot be read only loses the shortcut: the list is paged as before.
  const facts = await liveRaw(ctx, p.repo, p.number).catch((e: unknown) => {
    if (isPassCut(e)) throw e;
    return undefined;
  });
  if (isMap(facts) && typeof facts.changed_files === "number" && facts.changed_files > TOO_MANY_FILES) return null;
  const out: FileChange[] = [];
  const at = await diffAt(ctx, p);
  // No room means the next item waits, owed, for the continuation pass.
  const room = () => passRoom(ctx);
  for (let offset = 0; offset <= TOO_MANY_FILES; ) {
    // A list that outlasts the call is a failed read, not a big PR: the pass fails before its deadline, the failure is counted and the
    // next pass reads the list again (a PR past what GitHub lists never pages: the count above says so first).
    if (!room()) throw new Error("the file list could not be read within the call");
    const page = await diffPage(ctx, p, "files", offset, at);
    const files = isMap(page) && Array.isArray(page.files) ? page.files : [];
    // A rename names its old path too, so a rule on either path sees the change.
    for (const f of files) if (isMap(f) && typeof f.filename === "string") out.push({ path: f.filename, ...(typeof f.previous_filename === "string" ? { previous: f.previous_filename } : {}), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0 });
    if (!isMap(page) || typeof page.more !== "string" || !files.length) break;
    offset += files.length;
  }
  // GitHub stops at TOO_MANY_FILES, so a list that reaches it may be cut: it is never classified from.
  return out.length >= TOO_MANY_FILES ? null : out;
}

/**
 * The head's tier, read again unless it was read at this head under these rules and, `retargeted` false, against this base.
 * The update names the head it classified and the state it read: a push that landed while the files were read is never
 * overwritten with the older head's tier, and a classification computed from the pre-change author kind or rules never
 * overwrites the newer one at the same head. Whether this head is now classified (false: a newer head or state took it).
 */
export async function classifyHead(ctx: HostApi, tx: Tx, entry: Entry, p: Pr, retargeted: boolean): Promise<boolean> {
  const author = authorKind(p.author, p.association, p.own, p.fork);
  const stamp = tierStamp(entry, author);
  const row = (await tx.query("select tier, tier_head, tier_config from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  // A cached classification still reconciles what its tier names: a head that was ineligible when the tier was read (a draft, a manual
  // fork) becomes eligible without a new classification, and the run retired then must gate again rather than hide behind a posted one.
  if (!retargeted && storedTier(entry, row, p.head, author)) return true;
  const files = await filesOf(ctx, p);
  const c = files ? classify(factsOf(files, { author, base: p.base_ref, repo_class: entry.repo_class }), entry.rules) : tooMany(TOO_MANY_FILES + 1);
  const updated = await tx.query(
    "update prs set tier = $3, tier_rule = $4, tier_why = $5, tier_head = $6, tier_config = $7 where repo = $1 and number = $2 and head = $6 and tier_head is not distinct from $8 and tier_config is not distinct from $9",
    [p.repo, p.number, c.tier, c.rule, c.why.slice(0, 500), p.head, stamp, row?.tier_head ?? null, row?.tier_config ?? null],
  );
  return updated.rowCount > 0;
}

/**
 * A fingerprint of the PR's own change at its current head: each file's name, status and patch (hunk headers included), so two
 * heads with the same one made the same change over their own merge bases (a bare rebase or base merge). Null when GitHub cannot
 * show all of it (a patch left out or clipped, more than a few pages), which is never taken as the same.
 */
export async function patchPrint(ctx: HostApi, p: Pr): Promise<string | null> {
  const parts: unknown[] = [];
  const at = await diffAt(ctx, p);
  for (let offset = 0, page = 0; page < 10; page++) {
    const got = await diffPage(ctx, p, "patch", offset, at);
    const files = isMap(got) && Array.isArray(got.files) ? got.files : [];
    for (const f of files) {
      if (!isMap(f) || typeof f.filename !== "string" || f.patch_clipped !== undefined || f.status === "renamed" || typeof f.patch !== "string" || !f.patch) return null;
      parts.push([f.filename, text(f.status), f.patch]);
    }
    if (!isMap(got) || typeof got.more !== "string" || !files.length) return createHash("sha256").update(JSON.stringify(parts.sort())).digest("hex");
    offset += files.length;
  }
  return null;
}

/** The earlier head's finished, posted mandatory reviews, recorded again at this head: its change is the same, so they still stand and no round is spent. */
export async function carry(tx: Tx, p: Pr, from: string): Promise<boolean> {
  // Only a head whose mandatory reviews are all finished and posted can stand for this one: else this head is reviewed on its own.
  const open = (await tx.query("select 1 from runs where repo = $1 and number = $2 and head = $3 and mandatory and kind <> 'oneoff' and not (status = 'done' and posted = 'posted') limit 1", [p.repo, p.number, from])).rowCount;
  if (open) return false;
  const { rows } = await tx.query("select id, moment, engine, model, effort, partial, base_ref from runs where repo = $1 and number = $2 and head = $3 and mandatory and status = 'done' and posted = 'posted' and kind <> 'oneoff'", [p.repo, p.number, from]);
  for (const r of rows) {
    const combo = { engine: text(r.engine), model: text(r.model), effort: text(r.effort) };
    const id = `cr-${createHash("sha256").update(JSON.stringify([p.repo, p.number, p.head, "carried", text(r.id)])).digest("hex").slice(0, 16)}`;
    await tx.query(
      // The carried review keeps the base branch it reviewed against: one of an earlier base never stands for this one.
      "insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, posted, why, partial, base_ref, ended_at) values ($1, $2, $3, $4, $5, 'carried', $6, $7, $8, true, 'done', 'posted', 'carried: only the base was merged', $9, $10, now()) on conflict do nothing",
      [id, p.repo, p.number, p.head, text(r.moment), combo.engine, combo.model, combo.effort, typeof r.partial === "string" ? r.partial : null, typeof r.base_ref === "string" ? r.base_ref : null],
    );
  }
  return rows.length > 0;
}

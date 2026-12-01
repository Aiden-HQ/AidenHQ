// What an approval card tells the owner beyond its change: the task it belongs to (`task_title`), what was asked (`asked`: the
// task's own text, and for an agent's sub-task the owner's parent request as `from`) and why it reached him instead of being
// decided by AI (`why`). Read when a card waiting on the owner is served (the channels' cards, the board's records). The task is
// read from the control plane as the owner and kept 60 s per task so lists don't hammer it; a failed read leaves the title and
// the asked text empty and the card still shows. The words are kernel/sdk/src/card-words.ts, the same the board's Explain uses.
import type { Rec } from "./records.ts";
import { requestParts, type Issue } from "./review-loop.ts";
import { REVIEW_WORDS, RULES } from "../sdk/src/card-words.ts";

export type Asked = { text: string; from?: string };
export type CardContext = { task_title: string; asked: Asked | null; why: string };
type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
type Read = { task_title: string; asked: Asked | null };

const TTL_MS = 60_000;
/** The most a list waits for tasks to be read: past it the cards go out without their title and asked text (the read goes on and fills the cache). */
const READ_MS = 3_000;
/** How the kernel's daily chat task begins its description (channels.ts): that text is no one's request. */
export const ROLLING_CHAT = "Rolling chat thread for today.";
const oneLine = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * Why a card waits on the owner, in one plain sentence, and who filed it: from the record alone. Tier 2 is only the owner's veto
 * on the task, autonomy off, or the AI reviewer's escalation (tier.ts computeTier), so a record with neither a review nor
 * autonomy off is his veto; the reviewer's note is shown with it when autonomy turned its verdict into a note.
 */
export function whyOwner(r: Pick<Rec, "rule" | "review" | "review_code" | "requester">): string {
  const note = r.review ? oneLine(r.review, 200) : "";
  const reason =
    r.review_code === "owner_veto" ? REVIEW_WORDS.owner_veto!
    : r.review_code === "shadow" ? `${r.rule === "foreign-authority" ? RULES["foreign-authority"] : REVIEW_WORDS.shadow} The reviewer's note: ${note}`
    : r.review ? `The AI reviewer sent it to you: ${note}`
    : r.rule === "autonomy-off" || r.rule === "owner-approval" ? RULES[r.rule]!
    : REVIEW_WORDS.owner_veto!;
  const by = oneLine(r.requester.name || r.requester.key || r.requester.module || "", 60);
  return `${reason}${by ? ` ${by} filed it.` : ""}`;
}

export function createCardContext({ owner, now = Date.now }: { owner: Api; now?: () => number }) {
  const cache = new Map<string, { at: number; read: Promise<Read> }>();
  const issue = async (id: string): Promise<Issue> => {
    const r = await owner("GET", `/api/issues/${encodeURIComponent(id)}`);
    if (r.status !== 200) throw new Error(`no task ${id}`);
    return r.json;
  };
  const slow = (p: Promise<Read>): Promise<Read> => {
    let t: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<Read>((done) => { t = setTimeout(() => done({ task_title: "", asked: null }), READ_MS); })]).finally(() => clearTimeout(t));
  };
  const read = (task: string): Promise<Read> => {
    const hit = cache.get(task);
    if (hit && now() - hit.at < TTL_MS) return slow(hit.read);
    const fresh = issue(task).then(async (t) => {
      const p = await requestParts(t, issue);
      // The daily chat's own description is no one's request (the owner's words are its comments): left out, as a task's text or a parent's.
      const text = p.text.startsWith(ROLLING_CHAT) ? "" : p.text, from = p.parent && !p.parent.text.startsWith(ROLLING_CHAT) ? p.parent.text : "";
      return { task_title: p.title, asked: text || from ? { text, ...(from ? { from } : {}) } : null };
    }).catch((): Read => ({ task_title: "", asked: null }));
    if (cache.size > 500) for (const [k, v] of cache) if (now() - v.at >= TTL_MS) cache.delete(k);
    cache.set(task, { at: now(), read: fresh });
    return slow(fresh);
  };
  /** A card waiting on the owner, with its context (the record's own `why` even when its task can't be read). */
  return async (r: Pick<Rec, "task" | "rule" | "review" | "review_code" | "requester">): Promise<CardContext> => ({
    ...(r.task ? await read(r.task) : { task_title: "", asked: null }),
    why: whyOwner(r),
  });
}
export type ContextOf = ReturnType<typeof createCardContext>;

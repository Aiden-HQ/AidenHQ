import type { HostApi } from "./module.ts";
import { isMap } from "./util.ts";

// The most to-dos one tool answer lists, and the most of a title.
const LISTED = 30;
const TITLE_CHARS = 120;
// What someone owes the owner is no to-do of theirs: Open Loops follows and closes it.
const WAITING_ON = "waiting-on";

export type OwnerTask = { number: number; title: string; from?: string; since: string };

/**
 * The owner's open to-dos as a tool shows them to an agent holding news that may settle one: those asked before `before` (news
 * settles only an ask older than it), the ones filed about any of `people` (their ids at the source) first, then the newest.
 * `since` is when the ask was made at its source, else when it was filed. `owner_tasks_more` counts the ones left out, which
 * `task_search` finds. Empty when there are none.
 */
export async function ownerTasks(host: HostApi["host"], o: { before: number; people?: Iterable<string> }): Promise<{ owner_tasks?: OwnerTask[]; owner_tasks_more?: number }> {
  const people = new Set(o.people);
  const near: OwnerTask[] = [];
  const rest: OwnerTask[] = [];
  let after: string | undefined;
  do {
    const r = await host("tasks.find", { owner_open: true, ...(after ? { after } : {}) });
    for (const t of isMap(r) && Array.isArray(r.tasks) ? r.tasks.filter(isMap) : []) {
      const about = (Array.isArray(t.filings) ? t.filings : []).flatMap((f) => (isMap(f) && isMap(f.evidence) ? [f.evidence] : []));
      const asked = about.map((e) => (isMap(e.origin) ? Date.parse(String(e.origin.at)) : NaN)).filter(Number.isFinite);
      const at = Math.min(Date.parse(String(t.created_at)), ...asked);
      if ((Array.isArray(t.labels) && t.labels.includes(WAITING_ON)) || !(at < o.before)) continue;
      const since = new Date(at).toISOString();
      const from = about.map((e) => e.name).find((n) => typeof n === "string");
      const shared = about.some((e) => [e.author, ...(Array.isArray(e.parties) ? e.parties : [])].some((p) => typeof p === "string" && people.has(p)));
      (shared ? near : rest).push({ number: Number(t.number), title: String(t.title).slice(0, TITLE_CHARS), ...(typeof from === "string" ? { from } : {}), since });
    }
    after = isMap(r) && typeof r.next === "string" ? r.next : undefined;
  } while (after);
  const all = [...near, ...rest];
  return all.length ? { owner_tasks: all.slice(0, LISTED), ...(all.length > LISTED ? { owner_tasks_more: all.length - LISTED } : {}) } : {};
}

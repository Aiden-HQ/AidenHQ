// The small reads an approval card needs to name its target (a document's title, a thread's first comment), each bounded:
// the kernel plans a write under its own 30 s deadline and plans the record again just before execution, so a cosmetic
// read must never hold either up (a card that times out is never filed). What was read is kept, bounded, so the second plan
// reuses it instead of reading again: the same record must name the same document twice.
export type Call = (tool: string, args: Record<string, unknown>, document?: string, caller?: unknown) => Promise<{ text: string; isError?: boolean }>;

export const LOOKUP_MS = 3_000;
const KEEP = 500;

export async function within<T>(p: Promise<T | undefined>, ms = LOOKUP_MS): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((settle) => { timer = setTimeout(() => settle(undefined), ms); });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function parsed(text: string | undefined): any {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export function keep<K, V>(m: Map<K, V>, k: K, v: V): void {
  m.set(k, v);
  if (m.size > KEEP) m.delete(m.keys().next().value!);
}

const titles = new Map<string, string>();

/** A document's title from primer_get_document, or undefined when Primer doesn't answer with one in time. `reuse` (the kernel's revalidation plan) reads nothing and names the document from what the filing plan read; a filing always reads, so a renamed document is named as it is now. */
export async function titleOf(call: Call, id: string, reuse = false, caller?: unknown): Promise<string | undefined> {
  if (reuse) return titles.get(id);
  // ignore: a failed read reads as none
  const r = await within(call("primer_get_document", { documentId: id }, undefined, caller).catch(() => undefined));
  const j = r && !r.isError ? parsed(r.text) : undefined;
  const t = j?.title ?? j?.document?.title;
  if (typeof t !== "string" || !t.trim()) return undefined;
  keep(titles, id, t.trim());
  return t.trim();
}

export type Thread = { has: boolean; title?: string; excerpt?: string };
const threads = new Map<string, Thread>();

/** A thread's document title and first comment (primer_get_document and primer_get_comments, bounded, read side by side). `has`: the comments array (or a live document's `live.comments`) holds a comment whose `thread_id` is exactly this thread. `reuse` reads nothing and answers `has: false` (its tier is already decided). */
export async function threadOf(call: Call, documentId: string, threadId: string, reuse = false, caller?: unknown): Promise<Thread> {
  const key = `${documentId}|${threadId}`;
  if (reuse) return threads.get(key) ?? { has: false };
  const [doc, comments] = await Promise.all([
    // ignore: a failed lookup reads as none
    within(call("primer_get_document", { documentId }, undefined, caller).catch(() => undefined)),
    // ignore: a failed lookup reads as none
    within(call("primer_get_comments", { documentId }, undefined, caller).catch(() => undefined)),
  ]);
  const j = doc && !doc.isError ? parsed(doc.text) : undefined;
  const t = j?.title ?? j?.document?.title;
  const answer = comments && !comments.isError ? parsed(comments.text) : undefined;
  // Threads on the latest version (`comments`) and a live document's own threads (`live.comments`, which belong to no version).
  const first = [answer?.comments, answer?.live?.comments]
    .filter(Array.isArray)
    .flat()
    .find((c: any) => c?.thread_id === threadId);
  const said = first?.quote ?? first?.body ?? first?.text;
  const found: Thread = {
    has: Boolean(first),
    ...(typeof t === "string" && t.trim() ? { title: t.trim() } : {}),
    ...(typeof said === "string" && said.trim() ? { excerpt: few(said) } : {}),
  };
  keep(threads, key, found);
  return found;
}

export const few = (t: string, max = 160) => {
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};

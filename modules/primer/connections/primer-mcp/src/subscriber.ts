// The comment wake loop: one outbound SSE subscription to Primer's caller-scoped event stream (GET /api/events/stream?scope=me,
// resumed with Last-Event-ID). On a document an agent published (the ownership map, from publish receipts), a
// primer.comment.created, or a primer.version.published that is an automatic checkpoint of people's live edits (not by the
// connector's own Primer identity), wakes that agent's task with a fixed notice naming only ids and whether the author is the
// owner (never a name or the body: the agent reads them through the fenced Primer tools). Dispatch delivers the notice into the
// agent's live run, or starts the next.
// - Who: Primer records each write's provenance (`via`): a person's own session (`kind: "session"`), or one of their
//   authorizations (an OAuth grant or API key), optionally naming the acting agent. "By the owner" is that own act
//   (session, or a grant holding `decide`) by the principal the connector acts for; the connector signs in as an owner's
//   authorization, so its agents' writes are "by someone else", and so is another person's own act on a shared document.
//   A Primer old enough to have no `via` (the bundled one) falls back to GET /api/me's `viaUserId`, kept only for that compatibility.
// - Coalesced: after a wake, more comments and edits on that document within COALESCE_MS wake nobody (a burst is one wake);
//   the agent's next version or reply on the document ends that, and whatever arrived meanwhile and is still unaddressed gets
//   one wake then. An owner's comment always wakes: its notice is the only place that says it is the owner's.
// - Echo: every connector write runs through guard(), which records the comment ids its receipt names; events are held while
//   a write is in flight (the event can beat the receipt), then checked against those ids. An event whose provenance names
//   the connector's own authorization (GET /api/authorizations: a bearer sees only itself) is its own write too, never a wake.
// - Lifecycle: Primer's own rows carry `audience: "readers"` (clients may write the `primer` namespace but never that
//   audience), so the audience, not the namespace, tells them apart. The scope=me stream includes them by default.
// - Closed task: the kernel answers {closed}; the connector files one "Revisions: <title>" task for the owning agent (kernel
//   tasks route, keyed by the document so a retry is the same task), keeps it in its state and wakes that next time.
// - Batches: comments not yet addressed are pending; a version the connector publishes covers the comments that were pending
//   when its write started (one arriving mid-publish waits for the next batch), and a thread reply addresses that thread's.
//   A version Primer didn't make (nothing applied) covers nothing.
// - Durable: processed comment ids are stored once their wake is accepted, the stream cursor only after its event is handled,
//   so a restart replays without a second wake.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface Owner { task: string; agent: string }
export interface Kernel {
  wake(task: string, text: string): Promise<{ posted?: boolean; closed?: boolean }>;
  file(b: { title: string; description: string; agent: string; source: string; parent?: string }): Promise<{ id: string; identifier?: string }>;
}
interface DocState { pending: string[]; batches: { version?: string; comments: string[] }[]; revisions?: number; threads?: Record<string, string>; woken?: number; quiet?: string[] }
interface Identity { self: string; owner?: string; agent: boolean }
interface State { cursor?: string; created: string[]; processed: string[]; docs: Record<string, DocState>; held?: Event }
interface Event { id?: string; type: string; data: Record<string, unknown>; audience?: string; namespace?: string; via?: unknown; author?: string }
type Log = (msg: string, f?: Record<string, unknown>) => void;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[\w:.-]{1,200}$/;
const KEEP = 5000; // ids remembered (created, processed): far more than a stream replays
// Primer's reads (main.ts PRIMER_READ): they run unguarded, so a read's comment ids are never taken for the connector's own.
const READ = /^primer_(whoami|resolve_url|get_|list_|find_)/;
const permanent = (e: unknown) => [400, 403, 404, 409, 422].includes(Number((e as { status?: number }).status));
const id = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const COALESCE_MS = 5 * 60_000;

function createdIds(text: string): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key = ""): void => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, key));
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if ((k === "comment_id" || k === "commentId") && id(x)) out.add(x as string);
      else if (k === "id" && /comment/i.test(key) && id(x)) out.add(x as string);
      else walk(x, k);
    }
  };
  for (const m of text.matchAll(/\{[\s\S]*\}/g)) { try { walk(JSON.parse(m[0])); } catch { /* ignore: not JSON */ } }
  return [...out];
}

const by = (owner: boolean) => (owner ? "by the owner" : "by someone else");
export const notice = (doc: string, thread: string | undefined, comment: string, pending: number, owner = false) =>
  `New comment ${by(owner)} on Primer document ${doc} (thread ${thread ?? "unknown"}, comment ${comment}; ${pending} comment${pending === 1 ? "" : "s"} not yet addressed). Read the open threads with the Primer tools and handle them as the primer-docs skill says.`;
const editNotice = (doc: string, version: string, owner: boolean) =>
  `Primer document ${doc} was edited directly ${by(owner)} (checkpoint version ${version}). Read it and handle it as the primer-docs skill says.`;
const followUp = (doc: string, pending: number) =>
  `More happened on Primer document ${doc} since your last wake (${pending} comment${pending === 1 ? "" : "s"} not yet addressed, or direct edits). Read it and its open threads and handle them as the primer-docs skill says.`;

export function createSubscriber(o: {
  /** Read at use: the owner's Connect can save the address after this process started. */
  primer: string | (() => string);
  headers: () => Promise<Record<string, string>>;
  kernel: Kernel;
  owner: (documentId: string) => Owner | undefined;
  recordOwner: (documentId: string, owner: Owner) => void;
  stateFile: string;
  log: Log;
  /** The cutover's ingress tap (ingress-capture.ts): each stream event once it is handled and its cursor stored. Never awaited. */
  capture?: (ev: { id?: string; event?: string; data: string }, self: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const primerBase = (): string => (typeof o.primer === "function" ? o.primer() : o.primer);
  const st: State = existsSync(o.stateFile) ? { created: [], processed: [], docs: {}, ...JSON.parse(readFileSync(o.stateFile, "utf8")) } : { created: [], processed: [], docs: {} };
  const save = () => {
    st.created = st.created.slice(-KEEP);
    st.processed = st.processed.slice(-KEEP);
    writeFileSync(`${o.stateFile}.tmp`, JSON.stringify(st));
    renameSync(`${o.stateFile}.tmp`, o.stateFile);
  };
  const doc = (d: string) => (st.docs[d] ??= { pending: [], batches: [] });
  let me: { token: string; identity: Identity } | undefined;
  // The connector's own authorization: learned from GET /api/authorizations, where a bearer sees only itself. Kept per
  // token, so a reconnect (a new grant) asks again; a network or 5xx failure is not cached.
  let own: { token: string; id?: string; settled?: boolean } | undefined;
  /** `checked` is false when the answer couldn't be read (no token, a network error, a 5xx): then whether a write is
   * the connector's own is unknown, and the event waits for a replay rather than risk waking the agent on its own write. */
  async function ownAuthId(): Promise<{ checked: boolean; id?: string }> {
    let headers: Record<string, string>;
    try {
      headers = await o.headers();
    } catch {
      return { checked: false }; // not signed in yet: a later event asks again
    }
    const token = headers.authorization ?? JSON.stringify(headers);
    if (own?.token === token && (own.id || own.settled)) return { checked: true, ...(own.id ? { id: own.id } : {}) };
    try {
      const r = await f(`${primerBase()}/api/authorizations`, { headers, signal: AbortSignal.timeout(10_000) });
      // An old Primer has no such route: there is no authorization identity to learn, now or later.
      if (r.status === 404) {
        own = { token, settled: true };
        return { checked: true };
      }
      if (!r.ok) {
        // A refusal that answers the same way for this token (all of 4xx that isn't a retryable timeout or rate limit) is not an outage: there is no authorization identity to learn, so settle it rather than replay this event forever.
        if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
          own = { token, settled: true };
          o.log("the authorization identity is unavailable; events are classified without it", { status: r.status });
          return { checked: true };
        }
        return { checked: false };
      }
      const j = await r.json();
      const list = isRecord(j) && Array.isArray(j.authorizations) ? j.authorizations : [];
      // A bearer sees only its own; a session sees every one, and none of them is a single connector identity.
      const first = list.length === 1 ? list[0] : undefined;
      const found = isRecord(first) ? id(first.id) : undefined;
      own = { token, ...(found ? { id: found } : {}), settled: true };
      return { checked: true, ...(found ? { id: found } : {}) };
    } catch {
      return { checked: false };
    }
  }
  const viaOf = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
  /** The row's provenance says whether the acting principal wrote it as themselves (a session, or a grant holding `decide`);
   * a row from before provenance carries none, and is read by the old /api/me rule below. */
  const ownActOf = (row: Event): boolean | undefined => {
    const via = viaOf(row.via);
    return via ? via.kind === "session" || via.ownAct === true : undefined;
  };
  /** A write through the connector's own authorization: its own echo, never a wake. `undefined` means the check
   * couldn't be made, so the event must stay unacknowledged and be replayed. */
  async function echo(row: Event): Promise<boolean | undefined> {
    const via = viaOf(row.via);
    if (!via || typeof via.authId !== "string") return false;
    const auth = await ownAuthId();
    if (!auth.checked) return undefined;
    return auth.id !== undefined && via.authId === auth.id;
  }
  async function byOwner(row: Event): Promise<boolean> {
    const act = ownActOf(row);
    if (act === false) return false;
    const who = await identity();
    const author = id(row.data.author_id) ?? id(row.author);
    // A session (or a grant holding `decide`) is the owner's own word only on the principal the connector acts for:
    // another person's session or grant on a shared document is still someone else. The connector signs in as the owner
    // (connect), or as an agent user acting for the owner (self-host); before provenance it is always the latter relation.
    const principal = who?.agent ? who.owner : who?.self;
    if (act === undefined) return who?.owner !== undefined && author !== undefined && who.owner === author;
    return principal !== undefined && author !== undefined && principal === author;
  }
  // Who the connector signs in as, per token so a reconnect as another principal asks again.
  async function identity(): Promise<Identity | undefined> {
    let headers: Record<string, string>;
    try {
      headers = await o.headers();
    } catch {
      return undefined;
    }
    const token = headers.authorization ?? JSON.stringify(headers);
    if (me?.token === token) return me.identity;
    try {
      const r = await f(`${primerBase()}/api/me`, { headers, signal: AbortSignal.timeout(10_000) });
      const j = r.ok ? await r.json() : undefined;
      const self = isRecord(j) ? id(j.id) : undefined;
      if (self && isRecord(j)) me = { token, identity: { self, owner: id(j.viaUserId), agent: j.kind === "agent" } };
    } catch { /* ignore: not now: the next event asks again */ }
    return me?.token === token ? me.identity : undefined;
  }
  let inflight = 0;
  let drained: (() => void)[] = [];
  const idle = () => (inflight ? new Promise<void>((r) => drained.push(r)) : Promise.resolve());

  /** Runs one connector write (a version, a thread reply): events wait until it returns, and the comment ids its receipt names are the connector's own. A version covers the comments pending when it started, a reply its thread's; either ends the document's coalescing, and what arrived unwoken meanwhile and is still pending wakes once. */
  async function guard<T extends { text: string; isError?: boolean }>(tool: string, args: Record<string, unknown>, run: () => Promise<T>, document?: string): Promise<T> {
    if (READ.test(tool)) return run();
    const d = document ?? (typeof args.documentId === "string" ? args.documentId : undefined);
    const version = tool === "primer_add_version";
    const covers = version && d ? [...doc(d).pending] : [];
    inflight++;
    let after: (() => Promise<unknown>) | undefined;
    try {
      const r = await run();
      if (!r.isError) {
        st.created.push(...createdIds(r.text));
        if (d && st.docs[d]) {
          const s = doc(d);
          const made = /"version_?[iI]d"\s*:\s*"([\w-]+)"/.exec(r.text)?.[1];
          // A version Primer didn't make (nothing applied) addresses nothing; a reply addresses its thread's comments.
          // One that arrived unwoken during the burst may postdate what the agent read: it stays pending and gets the follow-up.
          const done = (version ? (made ? covers : []) : s.pending.filter((c) => s.threads?.[c] === args.thread_id)).filter((c) => !s.quiet?.includes(c));
          if (version && made) s.batches = [...s.batches, { version: made, comments: covers }].slice(-50);
          s.pending = s.pending.filter((c) => !done.includes(c));
          for (const c of done) delete s.threads?.[c];
          const left = (s.quiet ?? []).filter((q) => s.pending.includes(q) || (q.startsWith("edit:") && !(version && made)));
          s.woken = undefined;
          s.quiet = [];
          if (left.length) after = () => wake(d, followUp(d, s.pending.length));
        }
        save();
      }
      return r;
    } finally {
      if (--inflight === 0) { const w = drained; drained = []; w.forEach((r) => r()); }
      if (after) await after().catch((e: Error) => o.log("follow-up wake failed; the next event wakes it", { err: e.message }));
    }
  }

  /** The document's task is closed: one new numbered "Revisions" task for its agent (a fresh one rather than the closed task back from the kernel's idempotency), which becomes the document's owner in the map so the agent's versions and replies there are its own and the next comment wakes it. */
  async function revisions(d: string, own: Owner): Promise<string> {
    const s = doc(d);
    const n = s.revisions == null ? 0 : s.revisions + 1;
    let title = `document ${d}`;
    try {
      const r = await f(`${primerBase()}/api/documents/${encodeURIComponent(d)}`, { headers: await o.headers(), signal: AbortSignal.timeout(10_000) });
      const t = r.ok ? ((await r.json()) as { title?: unknown }).title : undefined;
      if (typeof t === "string" && t.trim()) title = t.trim().slice(0, 150);
    } catch { /* ignore: the id is title enough */ }
    const t = await o.kernel.file({
      title: `Revisions: ${title}`,
      description: `People are commenting on or editing Primer document ${d}, which you published on a task that is now closed. Revisions for it come here.\n\n${notice(d, undefined, "(see the open threads)", s.pending.length)}`,
      agent: own.agent, source: `primer-revisions:${d}:${n}`, ...(UUID.test(own.task) ? { parent: own.task } : {}),
    });
    s.revisions = n;
    o.recordOwner(d, { task: t.id, agent: own.agent });
    save();
    return t.id;
  }

  async function wake(d: string, text: string): Promise<string | undefined> {
    const own = o.owner(d);
    if (!own) return undefined;
    let target = own.task;
    try {
      // Closed: a new Revisions task, whose assignment starts its agent by itself (its description is the notice).
      if ((await o.kernel.wake(target, text)).closed) target = await revisions(d, own);
    } catch (e) {
      if (!permanent(e)) throw e; // the kernel or the network: the event replays
      o.log("wake refused for good; skipped", { document: d, task: target, err: (e as Error).message });
    }
    doc(d).woken = now();
    return target;
  }

  const coalescing = (s: DocState) => s.woken !== undefined && now() - s.woken < COALESCE_MS;

  /** Handles one comment event; false means it couldn't be acknowledged yet and the stream must replay it. */
  async function comment(p: Record<string, unknown>, row: Event): Promise<boolean> {
    const d = id(p.document_id), c = id(p.comment_id), thread = id(p.thread_id);
    if (!d || !c) return true;
    await idle();
    if (st.created.includes(c) || st.processed.includes(c)) return true;
    if (!o.owner(d)) return true;
    const own = await echo(row);
    if (own === undefined) return false;
    if (own) {
      st.processed.push(c);
      save();
      return true;
    }
    const owner = await byOwner(row);
    const s = doc(d);
    if (!s.pending.includes(c)) s.pending.push(c);
    if (thread) (s.threads ??= {})[c] = thread;
    let target: string | undefined;
    if (coalescing(s) && !owner) (s.quiet ??= []).push(c);
    else target = await wake(d, notice(d, thread, c, s.pending.length, owner));
    st.processed.push(c);
    save();
    o.log(target ? "comment wake" : "comment coalesced", { document: d, thread, comment: c, task: target });
    return true;
  }

  /** Handles one live-edit checkpoint; false means it couldn't be acknowledged yet and the stream must replay it. */
  async function version(p: Record<string, unknown>, row: Event): Promise<boolean> {
    const d = id(p.document_id), v = id(p.version_id);
    if (!d || !v || p.automatic !== true) return true;
    await idle();
    const key = `edit:${v}`;
    if (st.processed.includes(key) || !o.owner(d)) return true;
    const own = await echo(row);
    if (own === undefined) return false;
    if (own) return true;
    // The connector's own agent identity's checkpoints are not people's live edits, whatever their provenance.
    const who = await identity();
    if (who?.agent && id(p.author_id) === who.self) return true;
    const s = doc(d);
    let target: string | undefined;
    if (coalescing(s)) (s.quiet ??= []).push(key);
    else target = await wake(d, editNotice(d, v, await byOwner(row)));
    st.processed.push(key);
    save();
    o.log(target ? "edit wake" : "edit coalesced", { document: d, version: v, task: target });
    return true;
  }

  /** Handles one stream frame. False leaves the cursor where it was, so a reconnect replays this event. */
  async function handle(ev: Event): Promise<boolean> {
    // Primer's lifecycle rows are the ones with the server-only `readers` audience; clients may write the `primer`
    // namespace. Only a frame with no audience at all (an older Primer's stream) falls back to the namespace.
    const lifecycle = ev.audience !== undefined ? ev.audience === "readers" : ev.namespace === "primer" || ev.type.startsWith("primer.");
    if (lifecycle && ev.type === "primer.comment.created" && !(await comment(ev.data, ev))) return hold(ev);
    if (lifecycle && ev.type === "primer.version.published" && !(await version(ev.data, ev))) return hold(ev);
    if (ev.id) { st.cursor = ev.id; save(); }
    return true;
  }
  /** With a cursor, a reconnect replays this event; without one (the stream's first row), keep it so the next connection does. */
  function hold(ev: Event): false {
    if (!st.cursor) { st.held = ev; save(); }
    return false;
  }

  let stopped = false, ctl: AbortController | undefined;
  async function run() {
    let wait = 1000;
    while (!stopped) {
      try {
        // The address Connect saves can arrive after boot; wait quietly until it does.
        if (!primerBase()) throw Object.assign(new Error("Primer's address isn't saved yet"), { quiet: true });
        if (st.held) {
          if (!(await handle(st.held))) throw new Error("the held event's authorization check is still unavailable; replaying it");
          st.held = undefined;
          save();
        }
        const auth = await o.headers().catch((e) => { throw Object.assign(e as Error, { quiet: true }); }); // not signed in yet: wait
        ctl = new AbortController();
        const res = await f(`${primerBase()}/api/events/stream?scope=me`, { headers: { ...auth, accept: "text/event-stream", ...(st.cursor ? { "last-event-id": st.cursor } : {}) }, signal: ctl.signal });
        // A Primer without the stream (404, or an answer that isn't an event stream) waits quietly at the backoff's pace.
        if (!res.ok || !res.body || !/^text\/event-stream/.test(res.headers.get("content-type") ?? "")) throw Object.assign(new Error(`the event stream answered ${res.status}`), { quiet: res.status === 404 || res.ok });
        for await (const ev of sse(res.body)) {
          let data: Record<string, unknown>;
          try { data = JSON.parse(ev.data); } catch { continue; }
          // `event: primer.comment.created` with the payload as data, or Primer's event row {namespace, type, payload, documentId, audience, via}.
          const t = typeof data.type === "string" ? data.type : "";
          const namespace = typeof data.namespace === "string" ? data.namespace : undefined;
          const type = ev.event ?? (namespace && !t.startsWith(`${namespace}.`) ? `${namespace}.${t}` : t);
          const payload = { ...(typeof data.documentId === "string" ? { document_id: data.documentId } : {}), ...((data.payload && typeof data.payload === "object" ? data.payload : data) as Record<string, unknown>) };
          const handled = await handle({
            id: ev.id,
            type,
            data: payload,
            ...(typeof data.audience === "string" ? { audience: data.audience } : {}),
            ...(namespace ? { namespace } : {}),
            via: data.via,
            ...(typeof data.authorId === "string" ? { author: data.authorId } : {}),
          });
          // The connector's own authorization couldn't be checked: don't read past this event, reconnect at the cursor.
          if (!handled) throw new Error("the connector's own authorization couldn't be checked; replaying the event");
          o.capture?.(ev, me?.identity.self ?? "");
          wait = 1000; // only an event handled resets the backoff: a stream that closes at once, or an event that keeps failing, doesn't hammer
        }
      } catch (e) {
        if (stopped) return;
        ctl?.abort(); // leave the half-read stream so the next connection resumes at the stored cursor
        if (!(e as { quiet?: boolean }).quiet) o.log("event stream failed; reconnecting", { err: (e as Error).message, in_ms: wait });
      }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 60_000);
    }
  }

  return { guard, handle, run, stop: () => { stopped = true; ctl?.abort(); }, state: () => st };
}

export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ id?: string; event?: string; data: string }> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(buf.slice(i).match(/^\r?\n\r?\n/)![0].length + i);
      const ev: { id?: string; event?: string; data: string } = { data: "" };
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        const m = /^([a-z]+):\s?(.*)$/i.exec(line);
        if (!m) continue;
        if (m[1] === "data") data.push(m[2]!);
        else if (m[1] === "id") ev.id = m[2];
        else if (m[1] === "event") ev.event = m[2];
      }
      if (data.length) yield { ...ev, data: data.join("\n") };
    }
  }
}

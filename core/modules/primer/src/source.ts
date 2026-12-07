import { z, type Envelope, type Item, type Json, type ListenCtx, type SourceDecl, type SourceEvent, type WebhookResult } from "@aidenhq/core-sdk";

// Primer as a source (phase 4, ported from the legacy comment subscriber): one outbound SSE subscription to Primer's
// caller-scoped event stream, held by `listen` under the account's lease. Event only: each comment and each automatic
// checkpoint of people's live edits becomes one event; who wakes whom (ownership, coalescing, Revisions tasks) is the
// consumer's, not ingest's. The stream reaches the module through the host's `stream.open`, with the connection's
// credential, so the module holds none; every frame is pushed through `sources.push`, which answers after the commit.

export type Deps = { now: () => Date };

const primerDecl: SourceDecl = { name: "primer", tables: [], cursor: "token", historyDays: 0, everyMs: 0 };
const ID = /^[\w:.-]{1,200}$/;
const id = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : undefined);
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

const Frame = z.looseObject({ type: z.string().optional(), namespace: z.string().optional(), documentId: z.string().optional(), id: z.union([z.string(), z.number()]).optional(), payload: z.looseObject({}).optional() });
// What the host hands over for an event-stream frame: its data, and the `event:` name and `id:` the stream gave it; or the end of the stream.
const Closed = z.object({ closed: z.string() });
const Sse = z.object({ data: z.string(), event: z.string().optional(), id: z.string().optional() });
// The resume point a frame carries: the stream's own `id:`, else a row's `id` in its data (the same for the push and the listen).
const positionOf = (streamId: string | undefined, frame: z.infer<typeof Frame>) => id(streamId ?? (frame.id === undefined ? undefined : String(frame.id)));
// What `listen` pushes: the account, the frame's data and the stream's own `event` and `id`.
const Delivery = z.object({ account: z.string().min(1), frame: Frame, event: z.string().optional(), id: z.string().optional() });

// `primer.comment.created` with its payload as the frame, or Primer's event row `{ namespace, type, payload, documentId }`.
function typed(frame: z.infer<typeof Frame>, event?: string): { type: string; data: Record<string, unknown> } {
  const t = frame.type ?? "";
  const type = event ?? (frame.namespace !== undefined && !t.startsWith(`${frame.namespace}.`) ? `${frame.namespace}.${t}` : t);
  return { type, data: { ...(frame.documentId === undefined ? {} : { document_id: frame.documentId }), ...(frame.payload ?? frame) } };
}

const timeOf = (p: Record<string, unknown>): string | undefined => {
  for (const k of ["created_at", "createdAt", "occurred_at", "occurredAt", "at"]) {
    const v = p[k];
    if (typeof v === "string" && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
  }
  return undefined;
};

function eventOf(type: string, p: Record<string, unknown>): SourceEvent | undefined {
  const doc = id(p.document_id);
  if (!doc) return undefined;
  const author = id(p.author_id);
  const base = { resource: doc, object: doc, bot: false, ...(author ? { author } : {}) };
  if (type === "primer.comment.created") {
    const comment = id(p.comment_id);
    if (!comment) return undefined;
    const thread = id(p.thread_id);
    const version = id(p.version_id);
    return { ...base, id: `primer-comment:${comment}`, kind: type, ...(thread ? { thread } : {}), data: { document_id: doc, comment_id: comment, ...(thread ? { thread_id: thread } : {}), ...(version ? { version_id: version } : {}), ...(author ? { author_id: author } : {}) } };
  }
  if (type === "primer.version.published") {
    const version = id(p.version_id);
    if (!version) return undefined;
    return { ...base, id: `primer-version:${version}`, kind: type, data: { document_id: doc, version_id: version, automatic: p.automatic === true, ...(author ? { author_id: author } : {}) } };
  }
  return undefined;
}

export function primerSource({ now }: Deps) {
  const unpolled = (): never => {
    throw new Error("primer is a pushed source: it has no polling read");
  };
  return {
    decl: primerDecl,
    async scopes() {
      return [];
    },
    start: unpolled,
    fetch: unpolled,
    // One frame the listen pushed: the account is the one the kernel bound the call to, which `listen` carries in.
    async webhook(envelope: Envelope): Promise<WebhookResult> {
      const p = Delivery.safeParse(envelope.payload);
      if (!p.success) throw new Error("a primer delivery names its account and carries a frame");
      const { type, data } = typed(p.data.frame, p.data.event);
      const event = eventOf(type, data);
      // The event's own time when the frame carries one, so a stream replayed after downtime is not news twice over.
      const items: Item[] = event ? [{ at: timeOf(data) ?? now().toISOString(), events: [event] }] : [];
      // The stream's own `id:` is the resume point; a row that carries one in its data does the same.
      const position = positionOf(p.data.id, p.data.frame);
      return { account: p.data.account, scope: "events", items, ...(position ? { position } : {}) };
    },
    async listen({ account, position }: { account: string; position: string | null }, ctx: ListenCtx) {
      const signal = ctx.call.signal;
      // The event stream lives at the origin of the connection's own address (the setting `primer_mcp_url`).
      const set = z.object({ primer_mcp_url: z.object({ value: z.string() }) }).parse(await ctx.host("settings.read", { keys: ["primer_mcp_url"] }));
      const base = new URL(set.primer_mcp_url.value).origin;
      let pos = position;
      let wait = BACKOFF_MIN_MS;
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
        });
      while (!signal.aborted) {
        // Events are pushed in order, one at a time, each only after the one before it committed; the stream ends with a `{ closed }` frame.
        let chain: Promise<void> = Promise.resolve();
        let failure: Error | undefined;
        let ended: (why: string) => void = () => undefined;
        const closed = new Promise<string>((resolve) => (ended = resolve));
        const onFrame = (raw: unknown) => {
          const end = Closed.safeParse(raw);
          if (end.success) return void chain.then(() => ended(end.data.closed));
          chain = chain.then(async () => {
            if (failure) return;
            const sse = Sse.safeParse(raw);
            if (!sse.success) return;
            let frame: Json;
            try {
              frame = JSON.parse(sse.data.data);
            } catch {
              return;
            }
            const parsed = Frame.safeParse(frame);
            if (!parsed.success) return;
            const envelope: Envelope = { type: "primer.event", payload: { account, frame, ...(sse.data.event ? { event: sse.data.event } : {}), ...(sse.data.id ? { id: sse.data.id } : {}) } };
            // A frame that did not commit stops the listen: the next holder resumes from the last committed position, never past it.
            let answer: unknown;
            try {
              answer = await ctx.host("sources.push", envelope);
            } catch (err) {
              // The host refused the push (a lost lease, a closed call): the same stop as a push that did not commit.
              answer = { refused: err instanceof Error ? err.message : String(err) };
            }
            const pushed = z.object({ committed: z.literal(true) }).safeParse(answer);
            if (!pushed.success) {
              failure = new Error("a primer frame did not commit");
              ended("a frame did not commit");
              return;
            }
            pos = positionOf(sse.data.id, parsed.data) ?? pos;
            wait = BACKOFF_MIN_MS;
          });
        };
        try {
          await ctx.stream.open({ url: `${base}/api/events/stream?scope=me`, credential: true, headers: pos ? { "last-event-id": pos } : {}, kind: "sse" }, onFrame);
          await Promise.race([closed, new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("cancelled"), { once: true }))]);
        } catch {
          // A stream that would not open waits at the backoff's pace.
        }
        await chain.catch((err: unknown) => void (failure ??= err instanceof Error ? err : new Error(String(err))));
        if (failure) throw failure;
        if (signal.aborted) return;
        await sleep(wait);
        wait = Math.min(wait * 2, BACKOFF_MAX_MS);
      }
    },
  };
}

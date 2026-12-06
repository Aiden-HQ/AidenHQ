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

const Frame = z.looseObject({ type: z.string().optional(), namespace: z.string().optional(), documentId: z.string().optional(), id: z.string().optional(), payload: z.looseObject({}).optional() });
const Closed = z.object({ closed: z.string() });

// `primer.comment.created` with its payload as the frame, or Primer's event row `{ namespace, type, payload, documentId }`.
function typed(frame: z.infer<typeof Frame>): { type: string; data: Record<string, unknown> } {
  const t = frame.type ?? "";
  const type = frame.namespace !== undefined && !t.startsWith(`${frame.namespace}.`) ? `${frame.namespace}.${t}` : t;
  return { type, data: { ...(frame.documentId === undefined ? {} : { document_id: frame.documentId }), ...(frame.payload ?? frame) } };
}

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
      const p = z.object({ account: z.string().min(1), frame: Frame }).safeParse(envelope.payload);
      if (!p.success) throw new Error("a primer delivery names its account and carries a frame");
      const { type, data } = typed(p.data.frame);
      const event = eventOf(type, data);
      const items: Item[] = event ? [{ at: now().toISOString(), events: [event] }] : [];
      const position = id(p.data.frame.id);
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
        // Events are pushed in order, one at a time; the stream ends with a `{ closed }` frame saying why.
        let chain: Promise<void> = Promise.resolve();
        let ended: (why: string) => void = () => undefined;
        const closed = new Promise<string>((resolve) => (ended = resolve));
        const onFrame = (raw: unknown) => {
          const end = Closed.safeParse(raw);
          if (end.success) return void chain.then(() => ended(end.data.closed));
          chain = chain.then(async () => {
            let frame: Json;
            try {
              frame = typeof raw === "string" ? JSON.parse(raw) : raw;
            } catch {
              return;
            }
            const f = Frame.safeParse(frame);
            if (!f.success) return;
            const envelope: Envelope = { type: "primer.event", payload: { account, frame } };
            await ctx.host("sources.push", envelope);
            // Only a committed event moves the resume point and resets the backoff.
            const next = id(f.data.id);
            if (next) pos = next;
            wait = BACKOFF_MIN_MS;
          });
        };
        try {
          await ctx.stream.open({ url: `${base}/api/events/stream?scope=me`, credential: true, headers: pos ? { "last-event-id": pos } : {}, kind: "sse" }, onFrame);
          await Promise.race([closed, new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("cancelled"), { once: true }))]);
        } catch {
          // A stream that would not open waits at the backoff's pace.
        }
        await chain.catch(() => undefined);
        if (signal.aborted) return;
        await sleep(wait);
        wait = Math.min(wait * 2, BACKOFF_MAX_MS);
      }
    },
  };
}

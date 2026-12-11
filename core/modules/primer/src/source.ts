import { pushedSource, pushStream, z, type Envelope, type Item, type Json, type ListenCtx, type SourceDecl, type SourceEvent, type WebhookResult } from "@aidenhq/core-sdk";

// Primer as a source (phase 4, ported from the legacy comment subscriber): one outbound SSE subscription to Primer's
// caller-scoped event stream, held by `listen` under the account's lease. Event only: each comment and each automatic
// checkpoint of people's live edits becomes one event; who wakes whom (ownership, coalescing, Revisions tasks) is the
// consumer's, not ingest's. The stream reaches the module through the host's `stream.open`, with the connection's
// credential, so the module holds none; every frame is pushed through `sources.push`, which answers after the commit.

export type Deps = { now: () => Date };

const primerDecl: SourceDecl = { name: "primer", tables: [], cursor: "token", historyDays: 0, everyMs: 0 };
const ID = /^[\w:.-]{1,200}$/;
const id = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : undefined);

const Frame = z.looseObject({ type: z.string().optional(), namespace: z.string().optional(), documentId: z.string().optional(), id: z.union([z.string(), z.number()]).optional(), payload: z.looseObject({}).optional() });
// What the host hands over for an event-stream frame: its data, and the `event:` name and `id:` the stream gave it.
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
  return pushedSource({
    decl: primerDecl,
    // One frame the listen pushed: the account is the one the kernel bound the call to, which `listen` carries in.
    async webhook(envelope: Envelope): Promise<WebhookResult> {
      const p = Delivery.safeParse(envelope.payload);
      if (!p.success) throw new Error("a primer delivery names its account and carries a frame");
      const { type, data } = typed(p.data.frame, p.data.event);
      const event = eventOf(type, data);
      // A frame the stream delivers is news when it arrives: its own time can predate the account's connect and would be dropped.
      const items: Item[] = event ? [{ at: now().toISOString(), events: [event] }] : [];
      // The stream's own `id:` is the resume point; a row that carries one in its data does the same.
      const position = positionOf(p.data.id, p.data.frame);
      return { account: p.data.account, scope: "events", items, ...(position ? { position } : {}) };
    },
    async listen({ account, position }: { account: string; position: string | null }, ctx: ListenCtx) {
      // The event stream lives at the origin of the connection's own address (the setting `primer_mcp_url`).
      const set = z.object({ primer_mcp_url: z.object({ value: z.string() }) }).parse(await ctx.host("settings.read", { keys: ["primer_mcp_url"] }));
      const base = new URL(set.primer_mcp_url.value).origin;
      await pushStream(
        ctx,
        position,
        (onFrame, pos) => ctx.stream.open({ url: `${base}/api/events/stream?scope=me`, credential: true, headers: pos ? { "last-event-id": pos } : {}, kind: "sse" }, onFrame),
        (raw) => {
          const sse = Sse.safeParse(raw);
          if (!sse.success) return undefined;
          let frame: Json;
          try {
            frame = JSON.parse(sse.data.data);
          } catch {
            return undefined;
          }
          const parsed = Frame.safeParse(frame);
          if (!parsed.success) return undefined;
          const envelope: Envelope = { type: "primer.event", payload: { account, frame, ...(sse.data.event ? { event: sse.data.event } : {}), ...(sse.data.id ? { id: sse.data.id } : {}) } };
          return { envelope, position: positionOf(sse.data.id, parsed.data) };
        },
      );
    },
  });
}

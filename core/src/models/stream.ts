import { createParser } from "eventsource-parser";
import { z } from "zod";
import { ItemSchema, type Call, type Item, type Tokens, type Turn } from "./types.ts";

/** An in-band failure event: its raw data, for the provider to classify. `produced`: some output (text, an item, a delta) came first. */
export class StreamFailure extends Error {
  readonly data: string;
  readonly produced: boolean;
  /** Any event that was not a failure came first: the vendor accepted the call. */
  readonly started: boolean;
  /** What the failure event says the call used: the vendor billed it, so it ran. */
  readonly spent: Spent | undefined;
  constructor(data: string, produced: boolean, started = false, spent?: Spent) {
    super("the model's stream reported a failure");
    this.data = data;
    this.produced = produced;
    this.started = started;
    this.spent = spent;
  }
}
/** The usage an event reports: its tokens and, when the vendor prices it, its cost. */
export type Spent = { tokens: Tokens; costUsd?: number | undefined };
/** The stream ended before `response.completed` or `response.incomplete`. */
export class StreamCut extends Error {
  /** Output came before the cut, or the stream had named its generation: the vendor may have run (and billed) the call. */
  readonly ran: boolean;
  constructor(message: string, ran: boolean) {
    super(message);
    this.ran = ran;
  }
}

const Usage = z.looseObject({
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  input_tokens_details: z.looseObject({ cached_tokens: z.number().optional() }).nullish(),
  cost: z.number().nullish(),
});
const Done = z.looseObject({
  id: z.string().optional(),
  model: z.string().optional(),
  status: z.string().optional(),
  output: z.array(ItemSchema).optional(),
  usage: Usage.nullish(),
  incomplete_details: z.looseObject({ reason: z.string().optional() }).nullish(),
});
const Event = z.looseObject({
  type: z.string().optional(),
  delta: z.unknown().optional(),
  item: ItemSchema.optional(),
  response: Done.optional(),
  error: z.unknown().optional(),
});
const TextPart = z.looseObject({ type: z.string(), text: z.string().optional() });
const Message = z.looseObject({ type: z.literal("message"), content: z.array(TextPart) });
const FnCall = z.looseObject({
  type: z.literal("function_call"),
  call_id: z.string().optional(),
  id: z.string().optional(),
  name: z.string(),
  arguments: z.string().optional(),
});

type UsageIn = z.infer<typeof Usage> | null | undefined;
function tokensOf(u: UsageIn): Tokens {
  const cached = u?.input_tokens_details?.cached_tokens ?? 0;
  return { input: Math.max(0, (u?.input_tokens ?? 0) - cached), cached, output: u?.output_tokens ?? 0 };
}
// What a failure event reports it used, absent unless it names tokens or a cost above zero (a refusal may report zeros).
function spentOf(u: UsageIn): Spent | undefined {
  if (!((u?.input_tokens ?? 0) > 0 || (u?.output_tokens ?? 0) > 0 || (u?.cost ?? 0) > 0)) return undefined;
  return { tokens: tokensOf(u), ...(typeof u?.cost === "number" ? { costUsd: u.cost } : {}) };
}

type StreamResult = { turn: Turn; model: string; tokens: Tokens; costUsd?: number; usage: boolean; produced: boolean };

export const GENERATION = /^gen-[\w-]{1,190}$/;


/** The generation id on an event's or an error answer's envelope, never one nested in its output. */
export function envelopeId(data: string): string | undefined {
  try {
    const id = Event.safeParse(JSON.parse(data)).data?.response?.id;
    return id && GENERATION.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Reads one Responses SSE stream to its end; `onEvent` sees every parsed event (a keep-alive comment is none) and `onOutput` the first output, which are what the deadlines follow; `onText` sees every text delta. */
export async function readStream(
  body: ReadableStream<Uint8Array>,
  o: { model: string; onEvent(): void; onOutput(): void; onText?: (d: string) => void; generation: (id: string) => Promise<void> },
): Promise<StreamResult> {
  let text = "";
  let model = o.model;
  let incomplete: string | undefined;
  let done = false;
  const output: Item[] = [];
  const tokens: Tokens = { input: 0, cached: 0, output: 0 };
  let costUsd: number | undefined;
  let reported = false;
  let stamped = false;
  let produced = false;
  let started = false;
  let tokened = false;

  const handle = (data: string) => {
    if (!data || data === "[DONE]") return;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = Event.safeParse(raw);
    if (!parsed.success) return;
    const e = parsed.data;
    const failed = e.type === "error" || e.type === "response.failed" || (e.error !== undefined && !e.type);
    if (!failed) started = true;
    if (!produced && (e.delta !== undefined || e.item !== undefined)) produced = true;
    // The first-output deadline ends at a delta or a finished item, not at an announced one.
    if (!tokened && (e.delta !== undefined || (e.item !== undefined && e.type !== "response.output_item.added"))) {
      tokened = true;
      o.onOutput();
    }
    if (e.type === "response.output_text.delta" && typeof e.delta === "string") {
      text += e.delta;
      o.onText?.(e.delta);
      return;
    }
    if (e.type === "response.output_item.done" && e.item) {
      output.push(e.item);
      return;
    }
    if (failed) throw new StreamFailure(data, produced, started, spentOf(e.response?.usage));
    if (e.type !== "response.completed" && e.type !== "response.incomplete") return;
    const r = e.response ?? {};
    if (r.model) model = r.model;
    if (e.type === "response.incomplete" || r.status === "incomplete") incomplete = r.incomplete_details?.reason || "the answer was cut off";
    // The terminal response's output is the whole answer: it wins over the items the stream announced one by one.
    if (r.output) output.splice(0, output.length, ...r.output);
    reported = r.usage?.input_tokens !== undefined || r.usage?.output_tokens !== undefined;
    Object.assign(tokens, tokensOf(r.usage));
    costUsd = r.usage?.cost ?? undefined;
    done = true;
  };

  const events: string[] = [];
  const parser = createParser({ onEvent: (m) => events.push(m.data) });
  const dec = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      const r = await reader.read();
      // At the end, a last event the stream left unterminated still counts.
      parser.feed(r.done ? `${dec.decode()}\n\n` : dec.decode(r.value, { stream: true }));
      for (const data of events.splice(0)) {
        o.onEvent();
        // A generation id first seen in an event is stamped before that event is handled, even a failure.
        const id = stamped ? undefined : envelopeId(data);
        if (id) {
          stamped = true;
          await o.generation(id);
        }
        handle(data);
      }
      if (r.done || done) break;
    }
  } finally {
    // The stream is over either way; a failed cancel only frees it.
    await reader.cancel().catch(() => undefined);
  }
  if (!done) throw new StreamCut("the model's stream ended before the response completed", produced || stamped || started);

  if (!text) {
    for (const i of output) {
      const m = Message.safeParse(i);
      if (m.success) text += m.data.content.filter((c) => c.type === "output_text").map((c) => c.text ?? "").join("");
    }
  }
  const calls: Call[] = [];
  for (const i of output) {
    const c = FnCall.safeParse(i);
    if (c.success) calls.push({ id: c.data.call_id ?? c.data.id ?? "", name: c.data.name, arguments: c.data.arguments ?? "{}" });
  }
  const turn: Turn = incomplete
    ? { kind: "incomplete", reason: incomplete, text, output }
    : calls.length
      ? { kind: "calls", text, calls, output }
      : { kind: "final", text, output };
  return { turn, model, tokens, usage: reported, produced, ...(costUsd === undefined ? {} : { costUsd }) };
}

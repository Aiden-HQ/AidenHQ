import { createParser } from "eventsource-parser";
import { z } from "zod";
import type { Call, Item, Tokens, Turn } from "./types.ts";

/** An in-band failure event: its raw data, for the provider to classify. `produced`: some output (text, an item, a delta) came first. */
export class StreamFailure extends Error {
  readonly data: string;
  readonly produced: boolean;
  constructor(data: string, produced: boolean) {
    super("the model's stream reported a failure");
    this.data = data;
    this.produced = produced;
  }
}
/** The stream ended before `response.completed` or `response.incomplete`. */
export class StreamCut extends Error {}

const ItemSchema = z.record(z.string(), z.unknown());
const Usage = z.looseObject({
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  input_tokens_details: z.looseObject({ cached_tokens: z.number().optional() }).nullish(),
  cost: z.number().optional(),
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

type StreamResult = { turn: Turn; model: string; tokens: Tokens; costUsd?: number; usage: boolean };

export const GENERATION = /^gen-[\w-]{1,190}$/;


const Code = z.union([z.number(), z.string()]).optional();
const Failed = z.looseObject({
  code: Code,
  error: z.looseObject({ code: Code }).nullish().catch(undefined),
  response: z.looseObject({ error: z.looseObject({ code: Code }).nullish(), usage: Usage.nullish() }).optional().catch(undefined),
});
/**
 * Whether a stream's failure event is the vendor refusing the call it never ran: an error with a 4xx code other than a
 * timeout (an upstream's rate limit, no credit, a bad request) and no usage reported. The rule an HTTP refusal answers by;
 * a 5xx, a timeout, a code that isn't a status (our own adapters' in-band failures) may follow billed work.
 */
export function refusedInBand(data: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const f = Failed.safeParse(raw);
  if (!f.success) return false;
  const u = f.data.response?.usage;
  if (u && ((u.input_tokens ?? 0) > 0 || (u.output_tokens ?? 0) > 0 || (u.cost ?? 0) > 0)) return false;
  return refusalStatus(Number(f.data.error?.code ?? f.data.response?.error?.code ?? f.data.code));
}

/** A status the vendor answers a call it refused, and never ran, with: a 4xx other than a timeout. */
export const refusalStatus = (status: number): boolean => Number.isInteger(status) && status >= 400 && status <= 499 && status !== 408;

/** The generation id on an event's or an error answer's envelope, never one nested in its output. */
export function envelopeId(data: string): string | undefined {
  try {
    const id = Event.safeParse(JSON.parse(data)).data?.response?.id;
    return id && GENERATION.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Reads one Responses SSE stream to its end; `onBytes` sees every chunk (the idle cut), `onText` every text delta. */
export async function readStream(
  body: ReadableStream<Uint8Array>,
  o: { model: string; onBytes(): void; onText?: (d: string) => void; generation: (id: string) => Promise<void> },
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
    if (e.delta !== undefined || e.item !== undefined) produced = true;
    if (e.type === "response.output_text.delta" && typeof e.delta === "string") {
      text += e.delta;
      o.onText?.(e.delta);
      return;
    }
    if (e.type === "response.output_item.done" && e.item) {
      output.push(e.item);
      return;
    }
    if (e.type === "error" || e.type === "response.failed" || (e.error !== undefined && !e.type)) throw new StreamFailure(data, produced);
    if (e.type !== "response.completed" && e.type !== "response.incomplete") return;
    const r = e.response ?? {};
    if (r.model) model = r.model;
    if (e.type === "response.incomplete" || r.status === "incomplete") incomplete = r.incomplete_details?.reason || "the answer was cut off";
    // The terminal response's output is the whole answer: it wins over the items the stream announced one by one.
    if (r.output) output.splice(0, output.length, ...r.output);
    reported = r.usage?.input_tokens !== undefined || r.usage?.output_tokens !== undefined;
    const u = r.usage ?? {};
    const cached = u.input_tokens_details?.cached_tokens ?? 0;
    tokens.input = Math.max(0, (u.input_tokens ?? 0) - cached);
    tokens.cached = cached;
    tokens.output = u.output_tokens ?? 0;
    costUsd = u.cost;
    done = true;
  };

  const events: string[] = [];
  const parser = createParser({ onEvent: (m) => events.push(m.data) });
  const dec = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      const r = await reader.read();
      if (!r.done) o.onBytes();
      // At the end, a last event the stream left unterminated still counts.
      parser.feed(r.done ? `${dec.decode()}\n\n` : dec.decode(r.value, { stream: true }));
      for (const data of events.splice(0)) {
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
  if (!done) throw new StreamCut("the model's stream ended before the response completed");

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
  return { turn, model, tokens, usage: reported, ...(costUsd === undefined ? {} : { costUsd }) };
}

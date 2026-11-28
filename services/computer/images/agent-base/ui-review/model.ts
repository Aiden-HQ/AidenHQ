// The model client: the Responses format through the gateway (the shared reader, aidenhq-sdk/responses.ts), with images as
// input_image parts and a JSON schema. The engine reads only OPENROUTER_BASE_URL (the gateway's API base) and OPENROUTER_API_KEY
// (job boxes get both from the gateway). Every call has a hard timeout (request and answer body together); a call that times
// out or fails in transit is tried once more, and a model error (a plan limit included) never is. The first call with images is
// the vision probe: the provider's `unsupported` answer to a call with images is VisionUnavailable, and no later call sends them. An answer
// that is not the JSON asked for is retried once with the parse error quoted.
import { readFileSync } from "node:fs";
import { ModelError, respond } from "./aidenhq-sdk/responses.ts";

/** A run names a role, not a model id: the gateway resolves it to the active provider's default. */
export const DEFAULT_MODEL = "role:default";
/** One model call's hard limit, request and body together (a stalled stream once hung a fix-check for good). */
export const CALL_TIMEOUT_MS = 180_000;

export type AskOptions = {
  model: string; system: string; text: string; images: string[]; schema: object;
  /** Throws when the parsed answer has the wrong shape; the error message is quoted in the one retry. */
  validate?: (answer: unknown) => void;
  base?: string; key?: string;
  /** True once the run's budget is spent: no retry is sent after that. */
  over?: () => boolean;
  /** The reasoning effort: low (the default), medium or high. */
  effort?: "low" | "medium" | "high";
};

/** The run's spend, added up from each answer's usage.cost. */
export const spend = { usd: 0, calls: 0 };

const dataUri = (path: string) => `data:image/${path.endsWith(".png") ? "png" : "jpeg"};base64,${readFileSync(path).toString("base64")}`;

/** What the engine says when the provider's model can't read images (the probe is the run's first call, which carries a real screenshot). */
export const VISION_UNAVAILABLE = "vision unavailable";
export class VisionUnavailable extends Error {
  verdict = VISION_UNAVAILABLE;
  constructor(why: string) { super(`${VISION_UNAVAILABLE}: ${why}`); }
}
/** The one line a command prints when vision is unavailable: an explicit verdict, never a guess from text alone. */
export const visionVerdict = (e: unknown): string | undefined => (e instanceof VisionUnavailable ? JSON.stringify({ verdict: e.verdict }) : undefined);

type Message = { role: string; content: unknown };
// The first call with images (per gateway and model) runs alone, and the rest wait for its answer: a provider that refuses images sees one screenshot, not the whole batch.
const noVision = new Set<string>(), probes = new Map<string, Promise<unknown>>();

/**
 * One streamed Responses call through the gateway. The reader retries a transient failure once (a reset, a timeout, a 5xx, a
 * plain 429): it used to be this file's own Transient loop, and a provider at capacity is the same case. A typed `quota`,
 * `auth` or `unsupported` is never retried; nor is any other model answer.
 */
async function complete(o: AskOptions, input: Message[], withImages: boolean): Promise<string> {
  const base = o.base ?? process.env.OPENROUTER_BASE_URL;
  const key = o.key ?? process.env.OPENROUTER_API_KEY;
  if (!base || !key) throw new Error("ui-review: OPENROUTER_BASE_URL and OPENROUTER_API_KEY are required for a model call");
  const id = `${base}|${o.model}`;
  const call = async (): Promise<string> => {
    for (let n = 0; ; n++) {
      try {
        const r = await respond({
          url: base, headers: { authorization: `Bearer ${key}` }, model: o.model, effort: o.effort ?? "low", instructions: o.system, input, maxOutputTokens: 32000,
          schema: { name: "answer", schema: o.schema }, timeoutMs: CALL_TIMEOUT_MS, retry: true,
        });
        spend.usd += r.usage.costUsd ?? 0;
        spend.calls++;
        // A cut-off answer can still parse as JSON: it is not the verdict, so it fails here rather than pass as one.
        if (r.incomplete) throw new Error(`ui-review: the model's answer was cut off (${r.incomplete})`);
        return r.text;
      } catch (e) {
        if (withImages && e instanceof ModelError && e.kind === "unsupported") { noVision.add(id); throw new VisionUnavailable(e.message); }
        // The reader already retried a transient ModelError; a second one (or any other model answer) is final.
        if (e instanceof ModelError || n > 0 || o.over?.()) throw e;
      }
    }
  };
  if (!withImages) return call();
  const probe = probes.get(id);
  if (probe) {
    await probe;
    if (noVision.has(id)) throw new VisionUnavailable("the model refused the run's first screenshot");
    return call();
  }
  const first = call();
  probes.set(id, first.catch(() => {}));
  return first;
}

/** Asks the model for JSON matching `schema`. A malformed or mis-shaped answer is retried once with the error quoted; a second failure throws. */
export async function ask(o: AskOptions): Promise<unknown> {
  const content: unknown[] = [{ type: "input_text", text: o.text }, ...o.images.map((p) => ({ type: "input_image", image_url: dataUri(p) }))];
  const messages: Message[] = [{ role: "user", content }];
  const pics = o.images.length > 0;
  const parse = (raw: string): { value?: unknown; error?: string } => {
    try {
      const value = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
      o.validate?.(value);
      return { value };
    } catch (e) { return { error: (e as Error).message }; }
  };
  const first = await complete(o, messages, pics);
  const a = parse(first);
  if (a.error === undefined) return a.value;
  if (o.over?.()) throw new Error(`${a.error}; not asked again: the --max-usd budget is spent`);
  messages.push({ role: "assistant", content: [{ type: "output_text", text: first }] }, { role: "user", content: `That answer could not be used: ${a.error}\nAnswer again with only the JSON the schema asks for.` });
  const b = parse(await complete(o, messages, pics));
  if (b.error !== undefined) throw new Error(`model answer rejected twice: ${b.error}`);
  return b.value;
}

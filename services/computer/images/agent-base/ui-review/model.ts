// The model client: the Responses format through the gateway (@aidenhq/sdk/responses), images as input_image parts, JSON schema output. Reads only OPENROUTER_BASE_URL and OPENROUTER_API_KEY. Hard timeout per call; a timeout or transit failure is retried once, a model error (plan limit included) never. The first image call is the vision probe: an `unsupported` answer is VisionUnavailable and no later call sends images. A non-JSON answer is retried once with the parse error quoted.
import { readFileSync } from "node:fs";
import { ModelError, respond } from "@aidenhq/sdk/responses";

export const DEFAULT_MODEL = "role:default";
export const CALL_TIMEOUT_MS = 180_000;

export type AskOptions = {
  model: string; system: string; text: string; images: string[]; schema: object;
  validate?: (answer: unknown) => void;
  base?: string; key?: string;
  over?: () => boolean;
  effort?: "low" | "medium" | "high";
};

export const spend = { usd: 0, calls: 0 };

const dataUri = (path: string) => `data:image/${path.endsWith(".png") ? "png" : "jpeg"};base64,${readFileSync(path).toString("base64")}`;

export const VISION_UNAVAILABLE = "vision unavailable";
export class VisionUnavailable extends Error {
  verdict = VISION_UNAVAILABLE;
  constructor(why: string) { super(`${VISION_UNAVAILABLE}: ${why}`); }
}
export const visionVerdict = (e: unknown): string | undefined => (e instanceof VisionUnavailable ? JSON.stringify({ verdict: e.verdict }) : undefined);

type Message = { role: string; content: unknown };
// The first image call per gateway and model runs alone and the rest wait for it: a provider that refuses images sees one screenshot, not the batch.
const noVision = new Set<string>(), probes = new Map<string, Promise<unknown>>();

/** One streamed Responses call through the gateway. The reader retries a transient failure once (reset, timeout, 5xx, plain 429); `quota`, `auth`, `unsupported` and other model answers never. */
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
        if (r.incomplete) throw new Error(`ui-review: the model's answer was cut off (${r.incomplete})`);
        return r.text;
      } catch (e) {
        if (withImages && e instanceof ModelError && e.kind === "unsupported") { noVision.add(id); throw new VisionUnavailable(e.message); }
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
  // ignore: a failed probe is reported by the first call's own result
  probes.set(id, first.catch(() => {}));
  return first;
}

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

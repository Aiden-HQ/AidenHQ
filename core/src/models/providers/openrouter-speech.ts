import { z } from "zod";
import { OPENROUTER, OPENROUTER_KEY } from "./openrouter.ts";
import type { SecretPort } from "../types.ts";

export const TRANSCRIBE_MODEL = "openai/whisper-large-v3-turbo";
export const SPEAK_MODEL = "hexgrad/kokoro-82m";
const SPEAK_VOICE = "af_heart";
const LIST_MS = 10 * 60_000;

/** Endpoints a call is pinned to and the dearest one's price per unit (a second of audio, a character of text). */
type Pinned = { only: string[]; usdPerUnit: number };
/** A model's endpoints that keep nothing; `cheapest`: the ones at the lowest price, for a call whose answer reports no cost, so the listed price is the cost. */
export type PrivateRoute = Pinned & { cheapest: Pinned };
export type SpeechVendor = {
  hasKey(): boolean;
  /** Throws when the public list can't be read; undefined when no endpoint of the model qualifies. */
  route(model: string): Promise<PrivateRoute | undefined>;
  transcribe(o: { audio: string; format: string; only: string[]; signal: AbortSignal }): Promise<Response>;
  speak(o: { text: string; format: "mp3" | "pcm"; only: string[]; signal: AbortSignal }): Promise<Response>;
};

const ZdrList = z.looseObject({
  data: z.array(z.looseObject({ model_id: z.string(), tag: z.string(), pricing: z.looseObject({ prompt: z.coerce.number() }), safety_retention: z.boolean().optional() })),
});

/**
 * OpenRouter speech under zero data retention. `zdr: true` alone also admits "Safety Retention" endpoints on an account
 * that allows them (https://openrouter.ai/docs/guides/features/zdr.md), so each call is also pinned (`only`) to the
 * endpoints the public ZDR list marks as keeping nothing. A model with none, or a list that can't be read, gets no call.
 */
export function createOpenRouterSpeech(o: { secret: SecretPort; upstream?: string }): SpeechVendor {
  const upstream = o.upstream ?? OPENROUTER;
  const key = () => o.secret.secret(OPENROUTER_KEY) ?? "";
  let list: { at: number; data: z.infer<typeof ZdrList>["data"] } | undefined;
  const post = (path: string, body: object, only: string[], signal: AbortSignal) =>
    fetch(`${upstream}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ ...body, provider: { zdr: true, only } }),
      signal,
    });
  return {
    hasKey: () => key() !== "",
    async route(model) {
      if (!list || Date.now() - list.at > LIST_MS) {
        const res = await fetch(`${upstream}/endpoints/zdr`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`OpenRouter's zero data retention list answered ${res.status}`);
        list = { at: Date.now(), data: ZdrList.parse(await res.json()).data };
      }
      const private_ = list.data.filter((e) => e.model_id === model && e.safety_retention === false);
      if (!private_.length) return undefined;
      const prices = private_.map((e) => e.pricing.prompt);
      const low = Math.min(...prices);
      return { only: private_.map((e) => e.tag), usdPerUnit: Math.max(...prices), cheapest: { only: private_.filter((e) => e.pricing.prompt === low).map((e) => e.tag), usdPerUnit: low } };
    },
    transcribe: (x) => post("/audio/transcriptions", { model: TRANSCRIBE_MODEL, input_audio: { data: x.audio, format: x.format } }, x.only, x.signal),
    speak: (x) => post("/audio/speech", { model: SPEAK_MODEL, input: x.text, voice: SPEAK_VOICE, response_format: x.format }, x.only, x.signal),
  };
}

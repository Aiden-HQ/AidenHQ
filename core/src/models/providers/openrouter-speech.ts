import { OPENROUTER, OPENROUTER_KEY, pinnedRouting } from "./openrouter.ts";
import { privateEndpoints } from "./openrouter-private.ts";
import type { SecretPort } from "../types.ts";

export const TRANSCRIBE_MODEL = "openai/whisper-large-v3-turbo";
/** The voices the owner can pick (the `voice` setting): one speaker of each model. */
export const VOICES = {
  inworld: { model: "inworld/inworld-tts-2-flash", speaker: "Ashley" },
  elevenlabs: { model: "elevenlabs/eleven-v4-turbo", speaker: "sarah" },
  voxtral: { model: "mistralai/voxtral-mini-tts-3-1", speaker: "gb_jane_neutral" },
  kokoro: { model: "hexgrad/kokoro-82m", speaker: "af_heart" },
} as const;
export type Voice = keyof typeof VOICES;
export const DEFAULT_VOICE: Voice = "inworld";
export const isVoice = (v: unknown): v is Voice => typeof v === "string" && Object.hasOwn(VOICES, v);

/** Endpoints a call is pinned to and the dearest one's price per unit (a second of audio, a character of text). */
type Pinned = { only: string[]; usdPerUnit: number };
/** A model's endpoints that keep nothing; `cheapest`: the ones at the lowest price, for a call whose answer reports no cost, so the listed price is the cost. */
export type PrivateRoute = Pinned & { cheapest: Pinned };
export type SpeechVendor = {
  hasKey(): boolean;
  /** Throws when the public list can't be read; undefined when no endpoint of the model qualifies. */
  route(model: string): Promise<PrivateRoute | undefined>;
  transcribe(o: { audio: string; format: string; only: string[]; signal: AbortSignal }): Promise<Response>;
  speak(o: { voice: Voice; text: string; format: "mp3" | "pcm"; only: string[]; signal: AbortSignal }): Promise<Response>;
};

/** OpenRouter speech, every call pinned to endpoints that keep nothing (openrouter-private.ts). */
export function createOpenRouterSpeech(o: { secret: SecretPort; upstream?: string }): SpeechVendor {
  const upstream = o.upstream ?? OPENROUTER;
  const key = () => o.secret.secret(OPENROUTER_KEY) ?? "";
  const endpoints = privateEndpoints(upstream);
  const post = (path: string, body: object, only: string[], signal: AbortSignal) =>
    fetch(`${upstream}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
      body: JSON.stringify({ ...body, provider: pinnedRouting(only) }),
      signal,
    });
  return {
    hasKey: () => key() !== "",
    async route(model) {
      const private_ = await endpoints(model);
      if (!private_.length) return undefined;
      const prices = private_.map((e) => e.price);
      const low = Math.min(...prices);
      return { only: private_.map((e) => e.tag), usdPerUnit: Math.max(...prices), cheapest: { only: private_.filter((e) => e.price === low).map((e) => e.tag), usdPerUnit: low } };
    },
    transcribe: (x) => post("/audio/transcriptions", { model: TRANSCRIBE_MODEL, input_audio: { data: x.audio, format: x.format } }, x.only, x.signal),
    speak: (x) => post("/audio/speech", { model: VOICES[x.voice].model, input: x.text, voice: VOICES[x.voice].speaker, response_format: x.format }, x.only, x.signal),
  };
}

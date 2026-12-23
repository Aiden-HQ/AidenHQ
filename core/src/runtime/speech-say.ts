import { HostFns } from "@aidenhq/core-sdk";
import type { Refusal, WorkspaceId } from "../kinds/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import { createSpeech, type SpeechDeps } from "../speech/index.ts";

// `speech.say`: a short text in the voice and engine of the Board's Listen, as a WAV a module can play. The same spend
// limit, zero-retention rule and one-at-a-time turn as Listen (src/speech), the turn counted per module.

export function bindSpeechSay(host: ModuleHost, d: SpeechDeps & { ws: WorkspaceId }): void {
  const Args = HostFns["speech.say"].args;
  const speech = createSpeech(d);
  host.registerHostFn(
    "speech.say",
    Args,
    async (call, args) => {
      const a = Args.parse(args);
      // A run's spend counts toward its task's cap, which this keyed call can't: it is for module code outside one.
      if (call.ref) throw new HostRefused("speech.say is for module code outside an agent's run");
      const ended = new AbortController();
      call.cleanup.push(() => ended.abort(new Error("the call ended")));
      const signal = AbortSignal.any([ended.signal, AbortSignal.timeout(Math.max(1, Math.min(a.timeout_ms, call.deadline - Date.now())))]);
      const late = new Promise<"late">((resolve) => signal.addEventListener("abort", () => resolve("late"), { once: true }));
      const work = speech.inTurn(`module:${call.module.name}`, () => speech.say(d.ws, { text: a.text, format: "pcm", signal }), signal);
      const out = await Promise.race([work, late]);
      if (out === "late" || ("kind" in out && signal.aborted)) return { refused: "timeout", why: "the speech service gave no audio in time" };
      if ("kind" in out) return refused(out);
      // An answer that is not whole 16-bit samples is no audio.
      const { audio, rate } = out.value;
      if (!audio.length || audio.length % 2) return { refused: "failed", why: "the speech service sent no usable audio. Try again." };
      return { audio_base64: wav(audio, rate).toString("base64"), mime: "audio/wav" };
    },
    (m) => m.manifest.powers?.includes("speech") === true,
  );
}

const WHY: Record<string, "unavailable" | "limit" | "busy"> = { no_key: "unavailable", no_private_endpoint: "unavailable", reading_unavailable: "unavailable", spend_limit: "limit", speech_busy: "busy" };
const refused = (r: Refusal) => ({ refused: WHY[r.code] ?? "failed", why: r.why });

/** 16-bit little-endian mono samples behind the 44-byte header of a PCM WAV file. */
function wav(pcm: Buffer, rate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

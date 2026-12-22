import { defineModule, objectSchema } from "@aidenhq/core-sdk";

// voice.transcribe: a voice note's audio becomes its text on this server, through the module's own Whisper service.
const field = (o: unknown, k: string): unknown => (typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined);

const DECLARED = {
  voice: {
    transcribe: {
      description: "Turn a voice note's audio into text on this server, through its own Whisper service (the audio never leaves it): { audio_base64: the audio, base64-encoded, filename? a plain file name, default voice.ogg }. Returns { text }. The Telegram bot's source and the board's dictation call it.",
      input_schema: objectSchema({ audio_base64: { type: "string", minLength: 1, description: "the voice note's audio, base64-encoded" }, filename: { type: "string", pattern: "^[\\w.-]{1,100}$", description: "a plain file name, default voice.ogg" } }, ["audio_base64"]),
    },
  },
};

export default defineModule({
  hooks: { tools: () => DECLARED },
  tools: {
    voice: {
      transcribe: async (input, ctx) => {
        const audio = field(input, "audio_base64");
        const name = field(input, "filename") ?? "voice.ogg";
        if (typeof audio !== "string" || !audio) throw new Error("audio_base64 is the voice note's audio, base64-encoded");
        if (typeof name !== "string" || !/^[\w.-]{1,100}$/.test(name)) throw new Error("filename is a plain file name");
        const form = new FormData();
        form.append("audio_file", new Blob([Buffer.from(audio, "base64")]), name);
        // The multipart body as the platform encodes it, boundary and all.
        const encoded = new Response(form);
        const res = await ctx.services.call("whisper", {
          method: "POST",
          path: "/asr?encode=true&task=transcribe&output=json",
          headers: { "content-type": encoded.headers.get("content-type") ?? "multipart/form-data" },
          body_base64: Buffer.from(await encoded.arrayBuffer()).toString("base64"),
        });
        if (res.status !== 200) throw new Error(`whisper answered ${res.status}`);
        const text: unknown = field(JSON.parse(res.body), "text");
        return { text: typeof text === "string" ? text.trim() : "" };
      },
    },
  },
});

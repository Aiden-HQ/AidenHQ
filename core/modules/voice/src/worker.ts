import { defineModule } from "@aidenhq/core-sdk";

// voice.transcribe: a voice note's audio becomes its text on this server, through the module's own Whisper service.
const field = (o: unknown, k: string): unknown => (typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined);

export default defineModule({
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

import { z } from "zod";
import { log, refuse, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { TRANSCRIBE_MODEL, type SpeechVendor } from "../models/index.ts";
import { isOwner } from "../identity/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { KeyedBilling } from "../policy/index.ts";
import { createSpeech } from "../speech/index.ts";
import type { Store } from "../store/index.ts";
import { AUDIO_MAX_BYTES } from "./contract.ts";
import { contributed } from "./contributions.ts";
import { on, type AnyRoute } from "./route.ts";

/** The board's speech: dictation and reading aloud, over the shared speech calls (src/speech). */
type SpeechDeps = {
  store: Store;
  setting(ws: WorkspaceId, key: "speech" | "voice"): Promise<unknown>;
  billing: KeyedBilling;
  modules: ModuleHost;
  /** Absent where the board runs with no OpenRouter provider (test and development worlds). */
  vendor?: SpeechVendor | undefined;
};

const FORMATS: Record<string, string> = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/wav": "wav", "audio/mpeg": "mp3" };
// The fewest bytes a second any recording format packs (Opus at its floor), so size bounds how long a clip can run.
const AUDIO_MIN_BYTES_PER_SECOND = 750;

export function speechRoutes(d: SpeechDeps): AnyRoute[] {
  const { engine, inTurn, metered, say } = createSpeech(d);

  // The Voice notes add-on's read, as the module contributes it; absent while the module is off. Only a module the release
  // ships, serving it from its own worker: "on this server" promises the audio leaves for no other service.
  async function onServer(ws: WorkspaceId) {
    if (ws !== d.modules.registry.ws) return undefined;
    const [row] = await contributed(d.store, ws, "board.reads", "speech_transcribe");
    const e = z.object({ connection: z.string(), tool: z.string() }).safeParse(row?.entry);
    if (!row || !e.success) return undefined;
    const module = d.modules.registry.modules.get(row.contributor);
    const connection = module?.manifest.connections?.[e.data.connection];
    if (module?.tier !== "official" || connection?.transport.kind !== "worker" || !connection.tools?.read?.includes(e.data.tool)) return undefined;
    return e.data;
  }

  const asOwner = async <T>(ctx: { ws: WorkspaceId; user: UserId }, fn: () => Promise<T>) =>
    (await d.store.tx((tx) => isOwner(tx, ctx.ws, ctx.user))) ? inTurn(ctx.user, fn) : refuse("not_owner", "sign in as the owner");

  return [
    on("GET /api/speech", async ({ ws }) => {
      const now = await engine(ws);
      if (now === "server") return { engine: now, reads: false, needs: (await onServer(ws)) ? null : ("addon" as const) };
      return { engine: now, reads: true, needs: d.vendor?.hasKey() ? null : ("key" as const) };
    }),
    on("POST /api/speech/transcribe", (ctx) =>
      asOwner(ctx, async () => {
        const type = ctx.input.mime.split(";")[0]!.trim().toLowerCase();
        const format = FORMATS[type];
        if (!format) return refuse("bad_audio", "This browser records in a format speech can't read.");
        const bytes = Buffer.byteLength(ctx.input.audio, "base64");
        if (bytes > AUDIO_MAX_BYTES) return refuse("too_large", "That recording is too long. Keep it under five minutes.");
        const now = await engine(ctx.ws);
        // A recording goes only where it was made to go: the setting it was spoken under.
        if (ctx.input.engine !== now) return refuse("speech_changed", "Speech settings changed since you recorded this. Record it again.");
        if (now === "server") {
          const read = await onServer(ctx.ws);
          if (!read) return refuse("server_speech_off", "Turn on the Voice notes add-on to dictate on this server.");
          const got = await d.modules
            .readOwner({ connection: read.connection, tool: read.tool, args: { audio_base64: ctx.input.audio, filename: `dictation.${format}` } })
            .catch(() => undefined);
          const text = got?.kind === "ok" ? z.object({ text: z.string() }).safeParse(got.result) : undefined;
          if (!text?.success) {
            log("error", "board", "speech: on-server transcription failed", got?.kind ?? "error");
            return refuse("speech_failed", "Speech on this server did not answer. Just after you choose it, it takes a few minutes to download and start. Try again.");
          }
          return { text: text.data.text.trim() };
        }
        const out = await metered(
          ctx.ws,
          TRANSCRIBE_MODEL,
          (route) => (route.usdPerUnit * bytes) / AUDIO_MIN_BYTES_PER_SECOND,
          (v, { only }, signal) => v.transcribe({ audio: ctx.input.audio, format, only, signal }),
          async (res) => {
            const body = z.looseObject({ text: z.string(), usage: z.looseObject({ cost: z.number().optional() }).optional() }).parse(await res.json());
            return { value: body.text.trim(), costUsd: body.usage?.cost };
          },
        );
        return "kind" in out ? out : { text: out.value };
      }),
    ),
    on("POST /api/speech/say", (ctx) =>
      asOwner(ctx, async () => {
        const out = await say(ctx.ws, { text: ctx.input.text, format: "mp3" });
        return "kind" in out ? out : { audio: out.value.audio.toString("base64"), mime: "audio/mpeg" };
      }),
    ),
  ];
}

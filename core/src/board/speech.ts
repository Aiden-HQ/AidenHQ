import { randomUUID } from "node:crypto";
import { z } from "zod";
import { errText, log, refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { SPEAK_MODEL, TRANSCRIBE_MODEL, type PrivateRoute, type SpeechVendor } from "../models/index.ts";
import { isOwner } from "../identity/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import { stampGeneration, type KeyedBilling } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { AUDIO_MAX_BYTES } from "./contract.ts";
import { contributed } from "./contributions.ts";
import { on, type AnyRoute } from "./route.ts";

/**
 * The board's speech: dictation and reading aloud, on the one engine the `speech` setting names (never a second one on
 * failure). Audio and text pass through and are never stored or logged.
 */
type SpeechDeps = {
  store: Store;
  setting(ws: WorkspaceId): Promise<unknown>;
  billing: KeyedBilling;
  modules: ModuleHost;
  /** Absent where the board runs with no OpenRouter provider (test and development worlds). */
  vendor?: SpeechVendor | undefined;
};

const FORMATS: Record<string, string> = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/wav": "wav", "audio/mpeg": "mp3" };
const CALL_MS = 90_000;
const WAITING = 2;
// A request that waited longer than this is refused unsent: its caller may have given up, and a call made then would still cost.
const WAIT_MS = 15_000;
// The fewest bytes a second any recording format packs (Opus at its floor), so size bounds how long a clip can run.
const AUDIO_MIN_BYTES_PER_SECOND = 750;

const noKey = refuse("no_key", "Speech needs an OpenRouter key. Add one under Settings, or set Speech to On this server.");
const noRoute = refuse("no_private_endpoint", "OpenRouter has no speech endpoint that keeps nothing right now, so nothing was sent. Try again later, or set Speech to On this server.");
const failed = refuse("speech_failed", "The speech service did not answer. Try again.");

export function speechRoutes(d: SpeechDeps): AnyRoute[] {
  const engine = async (ws: WorkspaceId) => ((await d.setting(ws)) === "server" ? ("server" as const) : ("openrouter" as const));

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

  // One request at a time per user: the next one waits its turn, and a pile-up is refused.
  const turns = new Map<UserId, { tail: Promise<unknown>; size: number }>();
  async function inTurn<T>(user: UserId, fn: () => Promise<T>): Promise<T | Refusal> {
    const q = turns.get(user) ?? { tail: Promise.resolve(), size: 0 };
    const busy = refuse("speech_busy", "Still working on your last one. Try again in a moment.");
    if (q.size >= WAITING) return busy;
    turns.set(user, q);
    q.size++;
    const asked = Date.now();
    const run = q.tail.then(async (): Promise<T | Refusal> => (Date.now() - asked > WAIT_MS ? busy : fn()));
    q.tail = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      if (--q.size === 0) turns.delete(user);
    }
  }

  const asOwner = async <T>(ctx: { ws: WorkspaceId; user: UserId }, fn: () => Promise<T>) =>
    (await d.store.tx((tx) => isOwner(tx, ctx.ws, ctx.user))) ? inTurn(ctx.user, fn) : refuse("not_owner", "sign in as the owner");

  /**
   * One paid call under the install's spend limit. Settled at what `read` reports; a refusal before the vendor ran it
   * settles at nothing; an unknown end stays reserved for the reconciler.
   */
  async function metered<T>(
    ws: WorkspaceId,
    model: string,
    price: (route: PrivateRoute) => number,
    send: (vendor: SpeechVendor, route: PrivateRoute, signal: AbortSignal) => Promise<Response>,
    read: (res: Response, route: PrivateRoute) => Promise<{ value: T; costUsd?: number | undefined }>,
  ): Promise<{ value: T } | Refusal> {
    const vendor = d.vendor;
    if (!vendor?.hasKey()) return noKey;
    let route: PrivateRoute | undefined;
    try {
      route = await vendor.route(model);
    } catch (e) {
      log("error", "board", "speech: the zero data retention list could not be read", errText(e).slice(0, 200));
      return noRoute;
    }
    if (!route) return noRoute;
    const held = await d.store.tx((tx) => d.billing.reserveKeyed(tx, ws, { key: `speech:${randomUUID()}`, component: "speech", estimateUsd: price(route) }));
    if ("kind" in held) return held;
    const row = { ws, id: held.id };
    const settle = (s: { costUsd?: number | undefined; generationId?: string | undefined }, outcome: string, httpStatus: number | undefined, startedAt: number) =>
      d.store.tx((tx) =>
        d.billing.settle(tx, row, {
          model,
          tokens: { input: 0, cached: 0, output: 0 },
          ...(s.costUsd === undefined ? {} : { costUsd: s.costUsd }),
          ...(s.generationId ? { generationId: s.generationId } : {}),
          call: { latencyMs: Date.now() - startedAt, outcome, provider: "openrouter", ...(httpStatus ? { httpStatus } : {}) },
        }),
      );
    const startedAt = Date.now();
    try {
      const res = await send(vendor, route, AbortSignal.timeout(CALL_MS));
      if (!res.ok) {
        // Never the body: an upstream may echo what it was sent.
        await res.body?.cancel();
        log("error", "board", `speech: ${model} answered ${res.status}`);
        if (res.status >= 400 && res.status < 500) await settle({ costUsd: 0 }, "request", res.status, startedAt);
        return res.status === 401 || res.status === 402 ? refuse("speech_failed", "OpenRouter refused the key or it has no credit. Check it under Settings.") : failed;
      }
      const generationId = res.headers.get("x-generation-id") ?? undefined;
      // Named as soon as the vendor names it: an answer cut after this still trues up to its real cost.
      if (generationId) await d.store.tx((tx) => stampGeneration(tx, row, generationId));
      const out = await read(res, route);
      // A dictation whose answer reported no cost stays held: the reconciler reads it from the generation.
      if (out.costUsd !== undefined || !generationId) await settle({ costUsd: out.costUsd, generationId }, "ok", res.status, startedAt);
      return { value: out.value };
    } catch (e) {
      log("error", "board", `speech: ${model} failed`, e instanceof Error ? e.name : "error");
      return failed;
    }
  }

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
        if ((await engine(ctx.ws)) === "server") return refuse("reading_unavailable", "Reading aloud isn't available when Speech is on this server.");
        const text = ctx.input.text;
        const out = await metered(
          ctx.ws,
          SPEAK_MODEL,
          (route) => route.cheapest.usdPerUnit * text.length,
          (v, { cheapest }, signal) => v.speak({ text, only: cheapest.only, signal }),
          // The answer is the audio alone, so it is pinned to the cheapest endpoints, whose listed price is the cost.
          async (res, { cheapest }) => ({ value: Buffer.from(await res.arrayBuffer()).toString("base64"), costUsd: cheapest.usdPerUnit * text.length }),
        );
        return "kind" in out ? out : { audio: out.value, mime: "audio/mpeg" };
      }),
    ),
  ];
}

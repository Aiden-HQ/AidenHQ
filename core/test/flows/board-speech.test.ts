import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createOpenRouterSpeech } from "../../src/models/index.ts";
import { boardModulesWorld, boardWorld, workerModule, type BoardWorld } from "../board-world.ts";

// Speech on the Board: the one engine the `speech` setting names, under zero data retention with no retaining endpoint,
// under the spend limit, and with nothing of what was said kept.

const SAID = "the quarterly numbers look right";
const AUDIO = Buffer.from("a recording of someone speaking").toString("base64");
const endpoint = (model_id: string, tag: string, safety_retention: boolean, prompt = "0.000002") => ({ model_id, tag, safety_retention, pricing: { prompt } });

const vendor = {
  calls: [] as { path: string; body: Record<string, unknown> }[],
  list: [] as unknown[],
  status: 200,
  cut: false,
};
const listed = () => [
  endpoint("openai/whisper-large-v3-turbo", "keeps-nothing/a", false),
  endpoint("openai/whisper-large-v3-turbo", "keeps-for-safety", true),
  endpoint("hexgrad/kokoro-82m", "keeps-nothing/b", false, "0.000001"),
];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/endpoints/zdr") return Response.json({ data: vendor.list });
    vendor.calls.push({ path, body: (await req.json()) as Record<string, unknown> });
    if (vendor.status !== 200) return Response.json({ error: { message: SAID } }, { status: vendor.status });
    if (vendor.cut) return new Response("{not json", { headers: { "x-generation-id": "gen-cut" } });
    if (path === "/audio/speech") return new Response("mp3 bytes", { headers: { "content-type": "audio/mpeg", "x-generation-id": "gen-say" } });
    return Response.json({ text: ` ${SAID} `, usage: { seconds: 2, cost: 0.0004 } });
  },
});
afterAll(() => server.stop(true));

// A new list each time: the vendor caches what it read.
const speech = (key = "sk-or-test") => createOpenRouterSpeech({ secret: { secret: () => key }, upstream: server.url.href.replace(/\/$/, "") });
const dictate = (w: Pick<BoardWorld, "call">, mime = "audio/webm;codecs=opus", engine = "openrouter") => w.call("POST", "/api/speech/transcribe", { input: { audio: AUDIO, mime, engine } });

async function setting(w: Pick<BoardWorld, "call">, key: string, value: unknown) {
  const { rows } = (await w.call("GET", "/api/settings", { input: { scope: "core" } })).body as { rows: { key: string; subject: unknown; rev: number }[] };
  const row = rows.find((r) => r.key === `setting:${key}`)!;
  const got = await w.call("POST", "/api/settings", { input: { changes: [{ subject: row.subject, value, base: row.rev }] } });
  expect(got).toMatchObject({ status: 200 });
}

describe("speech through OpenRouter", () => {
  let w: BoardWorld;
  beforeAll(async () => {
    vendor.list = listed();
    w = await boardWorld({ board: { speech: speech() } });
  });
  afterAll(() => w.close());

  it("writes out a dictation at an endpoint that keeps nothing, bills it, and keeps none of it", async () => {
    expect((await w.call("GET", "/api/speech")).body).toEqual({ engine: "openrouter", reads: true, needs: null });
    expect(await dictate(w)).toEqual({ status: 200, body: { text: SAID } });
    expect(vendor.calls.at(-1)!.body).toEqual({ model: "openai/whisper-large-v3-turbo", input_audio: { data: AUDIO, format: "webm" }, provider: { zdr: true, only: ["keeps-nothing/a"] } });
    expect(await w.q("select component, status, cost_usd::float from core.spend")).toEqual([{ component: "speech", status: "settled", cost_usd: 0.0004 }]);
    const tables = await w.q("select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname in ('core', 'auth')");
    for (const { name } of tables) {
      const kept = await w.q(`select 1 from ${name} t where t::text like any($1) limit 1`, [[`%${SAID}%`, `%${AUDIO}%`]]);
      expect({ name, kept: kept.length }).toEqual({ name, kept: 0 });
    }
  });

  it("reads a reply aloud, and leaves its cost to the vendor's record of the generation", async () => {
    const got = await w.call("POST", "/api/speech/say", { input: { text: SAID } });
    expect(got.body).toEqual({ audio: Buffer.from("mp3 bytes").toString("base64"), mime: "audio/mpeg" });
    expect(vendor.calls.at(-1)!.body).toMatchObject({ model: "hexgrad/kokoro-82m", input: SAID, provider: { zdr: true, only: ["keeps-nothing/b"] } });
    const [row] = await w.q("select status, generation_id, reserved_usd::float from core.spend order by at desc limit 1");
    expect(row).toMatchObject({ status: "reserved", generation_id: "gen-say" });
    expect(row.reserved_usd).toBeCloseTo(SAID.length * 0.000001, 8);
  });

  it("refuses a recording it can't read, and settles a vendor's refusal at nothing", async () => {
    expect(await dictate(w, "video/quicktime")).toMatchObject({ status: 422, body: { code: "bad_audio" } });
    vendor.status = 429;
    const before = vendor.calls.length;
    const got = await dictate(w);
    expect(got).toMatchObject({ status: 422, body: { code: "speech_failed" } });
    expect(JSON.stringify(got.body)).not.toContain(SAID);
    // One engine, one try: nothing else is asked.
    expect(vendor.calls.length).toBe(before + 1);
    const [row] = await w.q("select status, cost_usd::float from core.spend order by at desc limit 1");
    expect(row).toEqual({ status: "settled", cost_usd: 0 });
    vendor.status = 200;
  });

  it("names the generation before the answer is read, so a cut answer stays held for the true-up", async () => {
    vendor.cut = true;
    expect(await dictate(w)).toMatchObject({ body: { code: "speech_failed" } });
    vendor.cut = false;
    const [row] = await w.q("select status, generation_id from core.spend order by at desc limit 1");
    expect(row).toEqual({ status: "reserved", generation_id: "gen-cut" });
  });

  it("is refused at the install's spend limit before anything is sent", async () => {
    await setting(w, "spend_day_usd", 0.000001);
    const before = vendor.calls.length;
    expect(await dictate(w)).toMatchObject({ body: { code: "spend_limit" } });
    expect(vendor.calls.length).toBe(before);
    await setting(w, "spend_day_usd", 50);
  });
});

describe("speech with no way to run", () => {
  it("says a key is missing, and sends nothing when every endpoint retains", async () => {
    vendor.list = [endpoint("openai/whisper-large-v3-turbo", "keeps-for-safety", true)];
    const keyless = await boardWorld({ board: { speech: speech("") } });
    const retaining = await boardWorld({ board: { speech: speech() } });
    const before = vendor.calls.length;
    expect((await keyless.call("GET", "/api/speech")).body).toMatchObject({ needs: "key" });
    expect(await dictate(keyless)).toMatchObject({ body: { code: "no_key" } });
    expect(await dictate(retaining)).toMatchObject({ body: { code: "no_private_endpoint" } });
    expect(vendor.calls.length).toBe(before);
    await keyless.close();
    await retaining.close();
  });
});

describe("speech on this server", () => {
  it("dictates through the module that offers it, and never reads aloud or falls back", async () => {
    const ears = workerModule("ears", { transcribe: `({ text: "heard " + input.filename })` }, { extra: "contributes:\n  board.reads:\n    - { id: speech_transcribe, connection: ears, tool: transcribe }\n" });
    const w = await boardModulesWorld({ ears });
    await setting(w, "speech", "server");
    const before = vendor.calls.length;
    expect((await w.call("GET", "/api/speech")).body).toEqual({ engine: "server", reads: false, needs: null });
    expect(await dictate(w, "audio/mp4", "server")).toEqual({ status: 200, body: { text: "heard dictation.m4a" } });
    expect(await w.call("POST", "/api/speech/say", { input: { text: SAID } })).toMatchObject({ body: { code: "reading_unavailable" } });
    // A recording made for OpenRouter stays unsent once the setting moved, and the other way round.
    expect(await dictate(w)).toMatchObject({ body: { code: "speech_changed" } });
    expect(vendor.calls.length).toBe(before);
    await w.close();
  });

  it("says the add-on is needed when nothing offers it", async () => {
    const w = await boardWorld({ board: { speech: speech() } });
    await setting(w, "speech", "server");
    expect((await w.call("GET", "/api/speech")).body).toMatchObject({ needs: "addon" });
    expect(await dictate(w, "audio/webm", "server")).toMatchObject({ body: { code: "server_speech_off" } });
    await w.close();
  });
});

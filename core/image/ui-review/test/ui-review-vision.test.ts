import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, visionVerdict, VisionUnavailable } from "../model.ts";

test("vision unavailable is explicit", async () => {
  const shot = join(mkdtempSync(join(tmpdir(), "uirv-")), "a.png");
  writeFileSync(shot, Buffer.from("iVBORw0KGgo=", "base64"));
  const bodies: Record<string, any>[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ error: { type: "unsupported", message: "this model takes no images" } }), { status: 400 });
  }) as never;
  try {
    const o = { model: "role:checker", system: "s", text: "t", images: [shot], schema: { type: "object" }, validate: (x: unknown) => x, base: "http://gw/api/v1", key: "k" };
    const e = await ask(o).catch((x) => x);
    expect(e).toBeInstanceOf(VisionUnavailable);
    expect(visionVerdict(e)).toBe('{"verdict":"vision unavailable"}');
    // The probe was one real screenshot as an input_image part, and nothing else is sent after the refusal.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.input[0].content[1]).toMatchObject({ type: "input_image", image_url: expect.stringMatching(/^data:image\/png;base64,/) });
    expect(await ask(o).catch((x) => x)).toBeInstanceOf(VisionUnavailable);
    expect(bodies).toHaveLength(1);
  } finally { globalThis.fetch = real; }
});

test("a transient gateway failure is retried once, a quota stop is not", async () => {
  const shot = join(mkdtempSync(join(tmpdir(), "uirv-")), "b.png");
  writeFileSync(shot, Buffer.from("iVBORw0KGgo=", "base64"));
  const real = globalThis.fetch;
  // A model of its own: the file's noVision set is keyed by gateway|model and outlives a test.
  const o = { model: "acme/transient-check", system: "s", text: "t", images: [shot], schema: { type: "object" }, validate: (x: unknown) => x, base: "http://gw/api/v1", key: "k" };
  let n = 0;
  // A 503 (the gateway at capacity) then the answer: retried once, by the reader.
  globalThis.fetch = (async () => { n++; return n === 1 ? new Response(JSON.stringify({ error: { type: "unavailable", message: "at capacity" } }), { status: 503 }) : new Response(`data: ${JSON.stringify({ type: "response.completed", response: { model: "m", output: [{ type: "message", content: [{ type: "output_text", text: "{\"ok\":true}" }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`); }) as never;
  try {
    // The first call with images is the vision probe: a 503 there is retried, not mistaken for a refusal.
    expect(await ask(o)).toEqual({ ok: true });
    expect(n).toBe(2);
    // A typed quota is the caller's: never retried (a second model, so the probe above isn't the one answering).
    let q = 0;
    globalThis.fetch = (async () => { q++; return new Response(JSON.stringify({ error: { type: "quota", message: "plan limit" } }), { status: 429 }); }) as never;
    await ask({ ...o, model: "acme/quota-check" }).catch(() => {});
    expect(q).toBe(1);
  } finally { globalThis.fetch = real; }
});

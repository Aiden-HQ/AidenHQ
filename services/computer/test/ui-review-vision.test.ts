import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, visionVerdict, VisionUnavailable } from "../images/agent-base/ui-review/model.ts";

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
    const o = { model: "role:default", system: "s", text: "t", images: [shot], schema: { type: "object" }, base: "http://gw/api/v1", key: "k" };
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

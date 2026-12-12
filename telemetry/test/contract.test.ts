import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Batch, BatchEnvelope, chunk, contactEmail, envOff, Event, MAX_BYTES, parseEvent, serialize, TelemetryHost } from "../../core/src/kinds/telemetry.ts";
import { batch, env, events, id } from "./fixture.ts";

const INSTALL = "8a6f2c1e-4b7d-4e2a-9c3f-1d2e3f4a5b6c";
const day = events(INSTALL, "2026-12-11");

// Every string the contract admits is a pattern or a format: free text has no field to travel in.
function unbounded(s: z.ZodType, path: string): string[] {
  const def = s._zod.def;
  switch (def.type) {
    // A plain z.string() has no format; .regex() and z.uuid() / z.iso.datetime() do.
    case "string": return (s as z.ZodString).format ? [] : [path];
    case "object": return Object.entries((s as z.ZodObject).shape).flatMap(([k, v]) => unbounded(v as z.ZodType, `${path}.${k}`));
    case "array": return unbounded((s as z.ZodArray).element as z.ZodType, `${path}[]`);
    case "union": return (s as z.ZodUnion).options.flatMap((o, i) => unbounded(o as z.ZodType, `${path}|${i}`));
    case "optional": case "nullable": return unbounded((s as z.ZodOptional).unwrap() as z.ZodType, path);
    case "record": return [...unbounded((s as z.ZodRecord).keyType as z.ZodType, `${path}{k}`), ...unbounded((s as z.ZodRecord).valueType as z.ZodType, `${path}{v}`)];
    case "pipe": return unbounded((s as z.ZodPipe).in as z.ZodType, path);
    default: return [];
  }
}

describe("contract", () => {
  test("every string field is bounded", () => {
    expect(unbounded(Event, "event")).toEqual([]);
    expect(unbounded(BatchEnvelope, "batch")).toEqual([]);
    expect(unbounded(TelemetryHost, "host")).toEqual([]);
  });

  test("the fixture's batches are valid and an unknown field is refused", () => {
    expect(Batch.safeParse(batch(INSTALL, "kernel", day.kernel)).success).toBe(true);
    expect(Batch.safeParse(batch(INSTALL, "updater", day.updater)).success).toBe(true);
    expect(Batch.safeParse(batch(INSTALL, "kernel", [{ ...day.kernel[0]!, problem: "token=abc" } as never])).success).toBe(false);
    expect(Batch.safeParse({ ...batch(INSTALL, "kernel", day.kernel), hostname: "x" }).success).toBe(false);
  });

  test("a kind is judged by its producer before its shape", () => {
    expect(Batch.safeParse(batch(INSTALL, "kernel", day.updater)).success).toBe(false);
    expect(parseEvent("kernel", day.updater[0])).toEqual({ ok: false, why: "producer" });
    expect(parseEvent("kernel", { kind: "chat.message", text: "hi" })).toEqual({ ok: false, why: "kind" });
    expect(parseEvent("kernel", { ...day.kernel[0], reason: "vendor said: bad token" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...day.kernel[3], day: "2026-02-31" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("updater", { kind: "telemetry.gap", id: id("g"), at: "2026-12-11T00:00:00.000Z", lost: 3, pruned: false }).ok).toBe(true);
  });

  test("run, model, tool and setup kinds take only literals and closed hours", () => {
    const [run, , model, , tool, milestone] = day.kernel.slice(4);
    for (const e of [run, model, tool, milestone]) expect(parseEvent("kernel", e).ok).toBe(true);
    expect(parseEvent("updater", run)).toEqual({ ok: false, why: "producer" });
    expect(parseEvent("kernel", { ...run, hour: "2026-12-11T11:30:00.000Z" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...run, end: "the harness said: token expired" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...model, model: "my private model; see https://x" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...model, outcome: "rate limited" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...tool, connection: "Acme Secret" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...tool, tool: "list_repos" })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...tool, failures: { "vendor text": 1 } })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...milestone, milestone: "first_app" })).toEqual({ ok: false, why: "shape" });
    // Bucket counts have the contract's fixed length, so any hours and installs merge; a percentile has no field.
    expect(parseEvent("kernel", { ...model, latency_ms: [1, 2, 3] })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...model, latency_p95_ms: 900 })).toEqual({ ok: false, why: "shape" });
    expect(parseEvent("kernel", { ...run, agent: "Mudit's private helper" })).toEqual({ ok: false, why: "shape" });
  });

  test("only a polygon.technology owner email is sent", () => {
    expect(contactEmail("Owner@Polygon.Technology ")).toBe("owner@polygon.technology");
    for (const e of ["a@polygon.technology.example.com", "a@sub.polygon.technology", "a@example.com", undefined, 7]) expect(contactEmail(e)).toBeUndefined();
  });

  test("DO_NOT_TRACK and AIDENHQ_TELEMETRY turn it off", () => {
    expect(envOff({ DO_NOT_TRACK: "1" })).toBe(true);
    expect(envOff({ AIDENHQ_TELEMETRY: "off" })).toBe(true);
    expect(envOff({ AIDENHQ_TELEMETRY: "on" })).toBe(false);
    expect(envOff({})).toBe(false);
  });

  test("chunk fits both limits and serialize refuses what doesn't", () => {
    const head = { v: 1 as const, install_id: INSTALL, producer: "kernel" as const, release: null, env };
    const many = Array.from({ length: 1_200 }, (_, i) => ({ ...day.kernel[0]!, id: id(String(i)) }));
    const parts = chunk(many, head, new Date("2026-12-12T00:00:00Z"));
    expect(parts.map((p) => p.events.length)).toEqual([500, 500, 200]);
    const big = Array.from({ length: 500 }, (_, i) => ({ ...day.kernel[3]!, id: id("big", String(i)), official_modules: Array.from({ length: 200 }, (_, j) => `module-name-${j}`) }));
    const split = chunk(big, head, new Date());
    expect(split.length).toBeGreaterThan(1);
    for (const p of split) expect(new TextEncoder().encode(serialize(p)).length).toBeLessThanOrEqual(MAX_BYTES);
    expect(() => serialize({ ...head, sent_at: new Date().toISOString(), events: big })).toThrow();
  });
});

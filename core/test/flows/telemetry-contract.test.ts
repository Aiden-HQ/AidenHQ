import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createHash } from "node:crypto";
import { MALICE_CODES } from "@aidenhq/core-sdk/reviewer";
import { exampleBatches, exampleEnv as env, telemetryExamples } from "../../src/kinds/telemetry-examples.ts";
import { Batch, BatchEnvelope, chunk, contactEmail, envOff, Event, MAX_BYTES, parseEvent, ReviewRefusal, serialize, TelemetryHost, type TelemetryEvent } from "../../src/kinds/telemetry.ts";

const INSTALL = "8a6f2c1e-4b7d-4e2a-9c3f-1d2e3f4a5b6c";
const day = telemetryExamples("2026-12-11");
const id = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
const batch = (install: string, producer: Batch["producer"], events: TelemetryEvent[]): Batch => ({ v: 1, install_id: install, producer, release: "core-2026.12.11", sent_at: new Date().toISOString(), env, events });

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
  test("every kind has an example for exactly the producers allowed to send it, and the example batches are valid", () => {
    const producers = ["kernel", "updater"] as const;
    const all = [...day.kernel, ...day.updater];
    for (const option of Event.options) {
      const kind = option.shape.kind.value;
      const sample = all.find((e) => e.kind === kind);
      expect(sample, `no example of ${kind}`).toBeDefined();
      for (const p of producers) expect(day[p].some((e) => e.kind === kind), `${p} and ${kind}`).toBe(parseEvent(p, sample).ok);
    }
    for (const b of exampleBatches(INSTALL, "2026-12-11", "2026-12-12T00:00:00.000Z")) expect(() => serialize(b)).not.toThrow();
  });

  test("the update review's refusals are the reviewer's own codes", () => {
    expect(ReviewRefusal.options).toEqual([...MALICE_CODES]);
  });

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

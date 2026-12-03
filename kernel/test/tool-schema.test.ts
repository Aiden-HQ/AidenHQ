import { test } from "node:test";
import assert from "node:assert/strict";
import { normaliseToolSchema, unresolvedRef } from "../src/tool-schema.ts";

test("a tuple's array-form items becomes one schema, in nested and defined positions alike", () => {
  const s = (items: unknown[], more: object = {}) => ({ type: "array", items, ...more });
  const out = normaliseToolSchema({ type: "object", properties: {
    same: s([{ type: "string" }, { type: "string" }], { additionalItems: false }),
    mixed: s([{ type: "string" }, { type: "number" }], { maxItems: 2 }),
    open: s([{ type: "string" }]),
    rest: s([{ type: "string" }], { additionalItems: { type: "number" } }),
    viaDefs: { $ref: "#/$defs/pair" } }, $defs: { pair: s([{ type: "string" }, { type: "number" }], { additionalItems: false }) } }) as any;
  assert.deepEqual(out.properties.same, { type: "array", maxItems: 2, items: { type: "string" } });
  assert.deepEqual(out.properties.mixed, { type: "array", maxItems: 2, items: { anyOf: [{ type: "string" }, { type: "number" }] } });
  assert.deepEqual(out.properties.open, { type: "array", items: { anyOf: [{ type: "string" }, {}] } });
  assert.deepEqual(out.properties.rest, { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } });
  assert.deepEqual(out.$defs.pair.items, { anyOf: [{ type: "string" }, { type: "number" }] });
  assert.equal(unresolvedRef(out), undefined);
});

test("a $ref left pointing at a removed tuple member is named", () => {
  const out = normaliseToolSchema({ type: "object", properties: { a: { type: "array", items: [{ type: "string" }, { type: "number" }] }, b: { $ref: "#/properties/a/items/0" } } });
  assert.equal(unresolvedRef(out), "#/properties/a/items/0");
});

test("a property named like a data keyword is still checked, while data under the keyword is not", () => {
  assert.equal(unresolvedRef({ type: "object", properties: { default: { $ref: "#/$defs/gone" }, enum: { type: "string" } } }), "#/$defs/gone");
  assert.equal(unresolvedRef({ type: "string", default: { $ref: "#/$defs/gone" }, examples: [{ $ref: "#/x" }] }), undefined);
});

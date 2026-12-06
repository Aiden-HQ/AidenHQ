import { expect, test } from "bun:test";
import { argsDigest, canonicalJson, writeDigest } from "../src/index.ts";

// Fixed vectors: every digest a recorded write, a decision or an adapter's authorization names. Changing these bytes
// strands every write recorded before the change.
const ARGS = { text: "hello\n\nSent by Gate", chat_id: "42", n: 1.5, nested: { b: [1, "é", null], a: true } };

test("canonical JSON sorts keys and keeps exact values", () => {
  expect(canonicalJson(ARGS)).toBe('{"chat_id":"42","n":1.5,"nested":{"a":true,"b":[1,"é",null]},"text":"hello\\n\\nSent by Gate"}');
});

test("the args digest an adapter checks", () => {
  expect(argsDigest(ARGS)).toBe("3e795a894b183b3f508e7f51f54d943e6b8672465886b0dccfa2ef812449c11f");
});

test("the write-envelope digest a write records", () => {
  const unsigned = "563301589f2aa6979865373749f46ccb9ef684bc4dedd8dbbef7af9a047a9dde";
  expect(writeDigest({ connection: "t", tool: "telegram_send", args: ARGS })).toBe(unsigned);
  // A stored row's null account and rendered request hash as absent.
  expect(writeDigest({ connection: "t", tool: "telegram_send", account: null, args: ARGS, rendered: null })).toBe(unsigned);
  expect(writeDigest({ connection: "gh", tool: "comment", account: "work", args: { body: "x" }, rendered: { requests: [{ method: "POST", path: "/x", body: { b: "x" } }] } })).toBe(
    "aa6f8b52704fef4528914df34d8dc9ad84faddf632a62f6a1a55d6216105860d",
  );
});

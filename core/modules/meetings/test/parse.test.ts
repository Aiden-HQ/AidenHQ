import { expect, test } from "bun:test";
import { meetDocKind } from "../src/parse.ts";

test("a Meet document's suffix names its kind, and anything else stays unknown", () => {
  expect(meetDocKind("L-Group Staff Meeting (bi-weekly) - 2025/02/10 11:56 EST - Transcript")).toBe("occurrence");
  expect(meetDocKind("Launch review (2026-12-07 10:00 GMT+04:00) - transcript")).toBe("occurrence");
  expect(meetDocKind("Launch review - 2026/12/07 10:00 GMT+04:00 - Notes by Gemini")).toBe("series");
  expect(meetDocKind("Launch review (2026-12-07 10:00 GMT+04:00)")).toBe("unknown");
  expect(meetDocKind("Launch review - Transcript summary")).toBe("unknown");
});

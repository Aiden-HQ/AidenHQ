import { expect, test } from "bun:test";
import { bundleFrame, errorShape } from "../src/error-report";

// The Board's error report: only this Board's bundle frames and the error's class name, never its message, host or another script.
const ORIGIN = "https://board.acme-payroll.example.com";

test("a frame is this Board's bundle file with line and column, from Chrome or Firefox stacks", () => {
  expect(bundleFrame(`    at Fe (${ORIGIN}/assets/index-Bx9_k2.js:1:48211)`, ORIGIN)).toBe("assets/index-Bx9_k2.js:1:48211");
  expect(bundleFrame(`Fe@${ORIGIN}/assets/index-Bx9_k2.js:1:48211`, ORIGIN)).toBe("assets/index-Bx9_k2.js:1:48211");
  expect(bundleFrame("    at x (https://cdn.acme.example.com/assets/widget.js:1:2)", ORIGIN)).toBeNull();
  expect(bundleFrame("    at x (chrome-extension://abc/assets/inject.js:1:2)", ORIGIN)).toBeNull();
});

test("the shape carries no message", () => {
  const e = new TypeError("salary of jane.doe@acme.example.com is undefined");
  e.stack = `TypeError: salary of jane.doe@acme.example.com\n    at Fe (${ORIGIN}/assets/index-Bx9_k2.js:1:48211)`;
  const shape = errorShape(e, ORIGIN);
  expect(shape).toEqual({ name: "TypeError", frames: ["assets/index-Bx9_k2.js:1:48211"] });
  expect(errorShape("thrown string", ORIGIN)).toEqual({ name: "other", frames: [] });
});

import { expect, test } from "bun:test";
import { visibleSlice } from "../../web/src/ModuleView";

// The slice of a module frame the owner can see: the frame's rect cut by the board's scrolling box and the top-level visual
// viewport (a phone keyboard shrinks the latter), in the frame's own pixels.
const frame = { top: -300, height: 1200, width: 390 };
const box = { top: 56, bottom: 800 };

test("the slice is the frame cut by the board's box", () => {
  expect(visibleSlice(frame, box)).toEqual({ top: 356, height: 744, width: 390 });
});

test("an open phone keyboard (a shorter visual viewport) shortens it", () => {
  expect(visibleSlice(frame, box, { offsetTop: 0, height: 450 })).toEqual({ top: 356, height: 394, width: 390 });
  expect(visibleSlice(frame, box, { offsetTop: 100, height: 450 })).toEqual({ top: 400, height: 450, width: 390 });
});

test("a frame wholly out of sight has no height", () => {
  expect(visibleSlice({ top: 900, height: 200, width: 390 }, box, { offsetTop: 0, height: 450 }).height).toBe(0);
});

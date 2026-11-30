// The host context the board hands a module's frame (web/src/ModuleView.tsx visibleFrame): the slice of the frame the board shows,
// cut to its `.app-main` scrolling box and the top-level visual viewport. The page-kit places a model picker inside that slice; on a
// phone the keyboard shrinks visualViewport without changing innerHeight, so without this cut the picker sat behind it (issue #2299).
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { visibleFrame } from "../../web/src/ModuleView";

// A frame of `height` tall whose top sits `frameTop` down the page, inside a `.app-main` box, under a visual viewport (or none).
function frameAt(o: { frameTop: number; height: number; box: { top: number; bottom: number }; vv?: { offsetTop: number; height: number } }) {
  const r = { top: o.frameTop, bottom: o.frameTop + o.height, height: o.height, width: 400 };
  const box = { getBoundingClientRect: () => ({ top: o.box.top, bottom: o.box.bottom }) };
  const frame = { getBoundingClientRect: () => r, closest: (sel: string) => (sel === ".app-main" ? box : null) } as unknown as HTMLIFrameElement;
  Object.defineProperty(globalThis, "visualViewport", { value: o.vv, configurable: true });
  return frame;
}
afterEach(() => Object.defineProperty(globalThis, "visualViewport", { value: undefined, configurable: true }));

describe("a module frame's visible slice", () => {
  it("is the frame inside its .app-main box, in the frame's own coordinates", () => {
    // The frame starts 100px down the box; the box ends 500px below the frame's top.
    expect(visibleFrame(frameAt({ frameTop: 100, height: 1000, box: { top: 0, bottom: 600 } }))).toEqual({ top: 0, height: 500, width: 400 });
    // Scrolled so the frame's top is above the box: the slice starts at the box's top edge.
    expect(visibleFrame(frameAt({ frameTop: 100, height: 1000, box: { top: 300, bottom: 2000 } }))).toEqual({ top: 200, height: 800, width: 400 });
  });

  it("also ends at a phone keyboard's visual viewport, intersected like the page-kit's own viewport()", () => {
    // The box is tall, but the visual viewport ends 450px down the frame (the keyboard sits below): the slice stops there.
    expect(visibleFrame(frameAt({ frameTop: 0, height: 1000, box: { top: 0, bottom: 1000 }, vv: { offsetTop: 0, height: 450 } }))).toEqual({ top: 0, height: 450, width: 400 });
    // The viewport scrolled down 200px: its top raises the slice's start, its bottom still ends it.
    expect(visibleFrame(frameAt({ frameTop: 0, height: 1000, box: { top: 0, bottom: 1000 }, vv: { offsetTop: 200, height: 300 } }))).toEqual({ top: 200, height: 300, width: 400 });
    // A viewport below the frame's own box never extends the slice: the smaller of the two wins.
    expect(visibleFrame(frameAt({ frameTop: 0, height: 1000, box: { top: 0, bottom: 400 }, vv: { offsetTop: 0, height: 900 } }))).toEqual({ top: 0, height: 400, width: 400 });
  });

  it("has no slice without a frame", () => {
    expect(visibleFrame(null)).toBeNull();
  });

  it("the board reposts the slice when the visual viewport changes, not only on a window resize", () => {
    // The keyboard raising resizes visualViewport without a window resize: the board must listen to it, or the frame keeps the
    // pre-keyboard slice and the picker can sit behind the keyboard even though visibleFrame reads it correctly.
    const src = readFileSync(new URL("../../web/src/ModuleView.tsx", import.meta.url), "utf8");
    expect(src).toMatch(/vv\?\.addEventListener\("resize", moved\)/);
    expect(src).toMatch(/vv\?\.removeEventListener\("resize", moved\)/);
  });
});

// The shared page-kit's model picker (services/shared/page-kit.js): a listed model the active provider can't run can be neither
// Entered nor clicked. The page would post a model it rejects, and the review would fall back to a default (issue #2299).
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

// The kit is a plain browser script (its globals are the page's); it reads `visualViewport` at import, so stand one up for happy-dom.
Object.defineProperty(globalThis, "visualViewport", { value: undefined, configurable: true });
const proto = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void };
proto.showPopover ??= function (this: HTMLElement) { this.dataset.open = "1"; };
proto.hidePopover ??= function (this: HTMLElement) { delete this.dataset.open; };
const { modelPicker } = new Function(`${readFileSync(new URL("../../../shared/page-kit.js", import.meta.url), "utf8")}\nreturn { modelPicker };`)() as {
  modelPicker: (k: { label: string; value: string; models: string[]; usable: (id: string) => boolean; onChange: (id: string) => void }) => HTMLElement;
};

const picker = (onChange: (id: string) => void) =>
  modelPicker({ label: "Review model", value: "", models: ["~openai/gpt-6.2-sol", "~openai/gpt-5.1-codex"], usable: (id) => id !== "~openai/gpt-5.1-codex", onChange });

afterEach(() => {
  document.body.replaceChildren();
});

describe("the page-kit model picker", () => {
  it("refuses a click on a listed model the provider can't run, and commits no id", () => {
    const picked: string[] = [];
    const el = picker((id) => picked.push(id));
    document.body.append(el);
    el.querySelector<HTMLElement>(".mp-trigger")!.click();
    const rows = [...el.querySelectorAll<HTMLElement>(".mp-opt")];
    const unusable = rows.find((r) => r.textContent?.includes("gpt-5.1-codex"))!; // the id, under its name
    unusable.click();
    expect(picked).toEqual([]); // nothing committed, exactly as the keyboard's Enter refuses
  });

  it("still commits a usable model, by click as by Enter", () => {
    const picked: string[] = [];
    const el = picker((id) => picked.push(id));
    document.body.append(el);
    el.querySelector<HTMLElement>(".mp-trigger")!.click();
    [...el.querySelectorAll<HTMLElement>(".mp-opt")].find((r) => r.textContent?.includes("gpt-6.2-sol"))!.click();
    expect(picked).toEqual(["~openai/gpt-6.2-sol"]);
  });
});

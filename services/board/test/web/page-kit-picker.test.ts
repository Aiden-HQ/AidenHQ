import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

// The model picker of the module pages' shared kit (kernel/sdk/assets/page-kit.js, plain browser script): it offers only the models the
// active provider can run, so a click and Enter can only pick one the page accepts.
const kit = readFileSync(new URL("../../../../kernel/sdk/assets/page-kit.js", import.meta.url), "utf8");
// happy-dom has no visual viewport; a browser always does.
(globalThis as { visualViewport?: unknown }).visualViewport = undefined;
const { modelPicker } = new Function(`${kit}\nreturn { modelPicker };`)() as { modelPicker: (k: object) => HTMLElement };

test("the list and the typed Use row hold only usable ids; a click and Enter pick the same ones", () => {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  let open = false;
  proto.showPopover = () => void (open = true);
  proto.hidePopover = () => void (open = false);
  const matches = proto.matches as (s: string) => boolean;
  proto.matches = function (this: HTMLElement, s: string) { return s === ":popover-open" ? open : matches.call(this, s); };
  const picked: string[] = [];
  const el = modelPicker({ label: "Review model", value: "", models: ["gpt-5.5", "~openai/gpt-sol-latest", "moonshotai/kimi-k3"], custom: true, usable: (id: string) => id.startsWith("gpt-"), onChange: (id: string) => picked.push(id) });
  document.body.append(el);
  const ids = () => [...el.querySelectorAll(".mp-opt .mp-id")].map((n) => n.textContent);
  (el.querySelector(".mp-trigger") as HTMLElement).click();
  expect(ids()).toEqual(["gpt-5.5"]);
  const input = el.querySelector(".mp-search input") as HTMLInputElement;
  input.value = "kimi";
  input.dispatchEvent(new Event("input"));
  expect(el.querySelectorAll(".mp-opt").length).toBe(0);
  input.value = "gpt-6";
  input.dispatchEvent(new Event("input"));
  expect(el.querySelector(".mp-opt .mp-use")?.textContent).toBe('Use "gpt-6"');
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  expect(picked).toEqual(["gpt-6"]);
});

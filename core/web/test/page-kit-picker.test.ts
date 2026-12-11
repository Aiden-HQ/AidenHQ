import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

// The model picker of the module pages' kit (core/src/board/page-kit.js, a plain browser script) lists the board's whole catalog, asked
// from the host (aidenhq/models) when a picker opens; the page's own models stay first as Recommended, and without a catalog they are all there is.
const kit = readFileSync(new URL("../../src/board/page-kit.js", import.meta.url), "utf8");
(globalThis as { visualViewport?: unknown }).visualViewport = undefined;
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
const shown = new WeakSet<object>();
proto.showPopover = function (this: HTMLElement) { shown.add(this); };
proto.hidePopover = function (this: HTMLElement) { shown.delete(this); };
const matches = proto.matches as (s: string) => boolean;
proto.matches = function (this: HTMLElement, s: string) { return s === ":popover-open" ? shown.has(this) : matches.call(this, s); };

// What GET /api/models words for an id (core/src/board/model-names.ts): the vendor's label and the id without versions.
const VENDOR: Record<string, string> = { openai: "OpenAI", moonshotai: "Moonshot AI" };
const family = (id: string) => id.replace(/^~/, "").split("-").filter((t) => !/^(v?\d+(\.\d+)*|\d{8})$/.test(t)).join("-");
const m = (id: string, name: string, created: string) => ({ id, name, provider: VENDOR[id.replace(/^~/, "").split("/")[0] ?? ""] ?? "", family: family(id), in: 1, cachedIn: 0, out: 4, output: 1000, context: 400_000, created, tools: true, reasoning: true });
const CATALOG = [
  m("~openai/gpt-luna-latest", "OpenAI: GPT Luna", "2026-11-01"),
  m("openai/gpt-luna-6.2", "OpenAI: GPT Luna 6.2", "2026-11-01"),
  m("openai/gpt-luna-6.1", "OpenAI: GPT Luna 6.1", "2026-09-01"),
  m("moonshotai/kimi-k3", "MoonshotAI: Kimi K3", "2026-10-01"),
];

/** A fresh kit (its own catalog cache and request ids) whose host answers aidenhq/models with `answer`. */
function load(answer: () => unknown) {
  const asked: string[] = [];
  const parent = { postMessage: (msg: { id?: number; method?: string }) => {
    if (!msg.method?.startsWith("aidenhq/")) return;
    asked.push(msg.method);
    Promise.resolve().then(() => { try { const result = answer(); window.dispatchEvent(Object.assign(new MessageEvent("message", { data: { jsonrpc: "2.0", id: msg.id, result } }), { source: parent })); } catch (e) { window.dispatchEvent(Object.assign(new MessageEvent("message", { data: { jsonrpc: "2.0", id: msg.id, error: { message: String((e as Error).message) } } }), { source: parent })); } });
  } };
  const { modelPicker } = new Function("parent", `${kit}\nreturn { modelPicker };`)(parent) as { modelPicker: (k: object) => HTMLElement };
  return { modelPicker, asked };
}
const settle = () => new Promise((r) => setTimeout(r, 5));
const open = (el: HTMLElement) => (el.querySelector(".mp-trigger") as HTMLElement).click();
const ids = (el: HTMLElement) => [...el.querySelectorAll(".mp-opt .mp-id")].map((n) => n.textContent);
const heads = (el: HTMLElement) => [...el.querySelectorAll(".mp-head")].map((n) => n.textContent);
const search = (el: HTMLElement, text: string) => { const i = el.querySelector(".mp-search input") as HTMLInputElement; i.value = text; i.dispatchEvent(new Event("input")); };

test("a search for a catalog model the page doesn't list finds it, the page's models stay first, older versions wait for a search", async () => {
  const { modelPicker, asked } = load(() => ({ models: CATALOG }));
  const el = modelPicker({ label: "Review model", value: "", models: ["~openai/gpt-sol-latest"], custom: true });
  document.body.append(el);
  open(el);
  expect(ids(el)).toEqual(["openai/gpt-sol-latest"]);
  await settle();
  expect(asked).toEqual(["aidenhq/models"]);
  expect(heads(el)).toEqual(["Recommended", "Latest aliases", "Moonshot AI", "OpenAI"]);
  expect(ids(el)).toEqual(["openai/gpt-sol-latest", "openai/gpt-luna-latest", "moonshotai/kimi-k3", "openai/gpt-luna-6.2"]);
  search(el, "luna");
  expect(ids(el)).toEqual(["openai/gpt-luna-latest", "openai/gpt-luna-6.2", "openai/gpt-luna-6.1"]);
  expect(el.querySelector(".mp-meta")?.textContent).toBe("400k · $1 / $4");
});

test("the catalog is asked once per page, and a failed read is asked again at the next open; meanwhile the page's models are all there is", async () => {
  let fail = true;
  const { modelPicker, asked } = load(() => { if (fail) throw new Error("not_ready"); return { models: CATALOG }; });
  const el = modelPicker({ label: "Review model", value: "", models: ["~openai/gpt-sol-latest"], custom: true });
  document.body.append(el);
  open(el); await settle();
  expect(ids(el)).toEqual(["openai/gpt-sol-latest"]);
  open(el); // closes
  fail = false;
  open(el); await settle();
  expect(asked.length).toBe(2);
  expect(ids(el)).toContain("moonshotai/kimi-k3");
  open(el); open(el); await settle();
  expect(asked.length).toBe(2);
});

test("usable still limits the catalog's models", async () => {
  const { modelPicker } = load(() => ({ models: CATALOG }));
  const el = modelPicker({ label: "Review model", value: "", models: ["gpt-5.5"], usable: (id: string) => id.startsWith("openai/") || id.startsWith("gpt-") });
  document.body.append(el);
  open(el); await settle();
  expect(ids(el)).toEqual(["gpt-5.5", "openai/gpt-luna-6.2"]);
});

test("a recommended newest version doesn't make its older sibling look new, and the highlighted row survives the catalog arriving", async () => {
  const { modelPicker } = load(() => ({ models: CATALOG }));
  const el = modelPicker({ label: "Review model", value: "", models: ["openai/gpt-luna-6.2", "moonshotai/kimi-k3"] });
  document.body.append(el);
  open(el);
  const input = el.querySelector(".mp-search input") as HTMLInputElement;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  await settle();
  expect(ids(el)).toContain("openai/gpt-luna-latest"); // the catalog has arrived
  expect(ids(el)).not.toContain("openai/gpt-luna-6.1");
  expect(el.querySelector(".mp-opt[data-active='true'] .mp-id")?.textContent).toBe("moonshotai/kimi-k3");
});

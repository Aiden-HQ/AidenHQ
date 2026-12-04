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

// The chips editor: a label typed but not yet Entered is part of the same draft, so removing an existing chip keeps it.
test("removing a chip keeps the entry typed but not yet added", async () => {
  const { editor } = new Function(`${kit}\nreturn { editor };`)() as { editor: (k: object) => HTMLElement };
  let value: string[] = ["old", "keep"];
  const el = editor({ kind: "chips", label: "Never close issues labelled", f: "r|protected_labels", value, set: (v: string[]) => { value = v; }, placeholder: "Add a label, press Enter" });
  document.body.append(el);
  const input = el.querySelector("input") as HTMLInputElement;
  input.value = "new";
  input.dispatchEvent(new Event("input"));
  await new Promise((r) => setTimeout(r, 250));
  expect(value).toEqual(["old", "keep", "new"]);
  (el.querySelector(".chip .x") as HTMLElement).click();
  expect(value).toEqual(["keep", "new"]);
  el.remove();
});

// In an ordered (dups) list, the entry a removal put in the draft is not added again while it is still typed, and a late debounce
// never doubles it: the text stays one entry, and once its chip goes the text is pending again exactly once.
test("an ordered list never doubles the entry a removal kept", async () => {
  const { editor } = new Function(`${kit}\nreturn { editor };`)() as { editor: (k: object) => HTMLElement };
  let value: string[] = ["a", "b", "c"];
  const el = editor({ kind: "chips", dups: true, label: "Stages", f: "r|stages", value, set: (v: string[]) => { value = v; } });
  document.body.append(el);
  const input = el.querySelector("input") as HTMLInputElement;
  const chips = () => [...el.querySelectorAll<HTMLElement>(".chip .x")];
  input.value = "new";
  chips()[0]!.click();
  expect(value).toEqual(["b", "c", "new"]);
  input.dispatchEvent(new Event("input"));
  await new Promise((r) => setTimeout(r, 250));
  expect(value).toEqual(["b", "c", "new"]);
  chips().at(-1)!.click();
  input.dispatchEvent(new Event("input"));
  await new Promise((r) => setTimeout(r, 250));
  expect(value.filter((x) => x === "new").length).toBeLessThanOrEqual(1);
  expect(value).toEqual(["b", "c", "new"]);
  el.remove();
});

// The kit's flush (the host's ui/flush, sent before Save): a debounced edit still in its timer runs now, its proposal is posted in
// order, and flush resolves only after that proposal's answer has come back, so the host's Save reads the value on screen.
test("flush runs a pending debounced edit and waits for its proposal's answer", async () => {
  // A parent stand-in that is the page's host: every tools/call it receives is held until the test answers it.
  const held: any[] = [];
  (globalThis as any).parent = { postMessage: (m: any) => { if (m.method === "tools/call") held.push(m); } };
  const k = new Function(`${kit}\nreturn { flush, editor, inOrder, tool };`)() as {
    flush: () => Promise<void>;
    editor: (k: object) => HTMLElement;
    inOrder: (fn: () => Promise<unknown>) => Promise<unknown>;
    tool: (name: string, args: unknown) => Promise<unknown>;
  };
  const proposed: unknown[] = [];
  const set = (v: number) => void k.inOrder(async () => { await k.tool("maintainer_configure", { days: v }); proposed.push(v); });
  const el = k.editor({ kind: "num", label: "Days", f: "acme|no_reply_days", value: 1, set });
  document.body.append(el);
  const input = el as HTMLInputElement;
  input.value = "14";
  input.dispatchEvent(new Event("input"));
  // Still in the 200 ms debounce: nothing is proposed yet.
  expect(held).toHaveLength(0);
  expect(proposed).toEqual([]);

  let done = false;
  const flushed = k.flush().then(() => (done = true));
  await new Promise((r) => setTimeout(r, 20));
  // The edit ran and its proposal reached the host, but no answer has come: flush must still wait.
  expect(held).toHaveLength(1);
  expect(done).toBe(false);
  // Answering it lets the queue drain, and flush resolves.
  window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", id: held[0].id, result: { structuredContent: {} } }, source: (globalThis as any).parent }));
  await flushed;
  expect(done).toBe(true);
  expect(proposed).toEqual([14]);
  el.remove();
});


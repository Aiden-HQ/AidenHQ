import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The kit's ui/flush answer (kernel/sdk/assets/page-kit.js): it must arrive after the page's own flush listener has run its pending
// edit and that edit's proposal has come back. A page on an SDK older than the kit's later() keeps its own timer and paints its
// own listener; the kit still settles the queue behind it, so the board's Save sees the value on screen.
const kit = readFileSync(new URL("../../../../kernel/sdk/assets/page-kit.js", import.meta.url), "utf8");
(globalThis as { visualViewport?: unknown }).visualViewport = undefined;

// The kit answers ui/flush after a page's own listener has had its say: a field the kit doesn't debounce (the Maintainer day
// input, on a page that pins an SDK older than later()) still runs its pending edit and queues it before the answer goes out.
test("ui/flush answers only after the page's own listener queued its edit", async () => {
  const held: any[] = [];
  (globalThis as any).parent = { postMessage: (m: any) => { if (m.method === "tools/call") held.push(m); else if (!m.method && m.id !== undefined) held.push(m); } };
  const k = new Function(`${kit}\nreturn { inOrder, tool };`)() as {
    inOrder: (fn: () => Promise<unknown>) => Promise<unknown>;
    tool: (name: string, args: unknown) => Promise<unknown>;
  };
  // The page's own pattern: a raw timer, and a listener that runs it on ui/flush (what a page on an older kit must do).
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pushed = -1;
  const push = (v: number) => void k.inOrder(async () => { await k.tool("maintainer_configure", { days: v }); pushed = v; });
  const input = document.createElement("input");
  input.value = "1";
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => push(Number(input.value)), 200); });
  addEventListener("message", (e) => { if ((e as MessageEvent).data?.method === "ui/flush") { clearTimeout(timer); push(Number(input.value)); } });
  input.value = "14";
  input.dispatchEvent(new Event("input"));

  window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", id: "f1", method: "ui/flush" }, source: (globalThis as any).parent }));
  const posts = () => held.filter((m) => m.method === "tools/call");
  const answer = () => held.find((m) => m.id === "f1" && !m.method);
  await new Promise((r) => setTimeout(r, 10));
  // The page's listener queued the call; the kit's answer waits until that call is back, so Save finds the bar holding 14.
  expect(posts()).toHaveLength(1);
  expect(answer()).toBeUndefined();
  window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", id: posts()[0].id, result: { structuredContent: {} } }, source: (globalThis as any).parent }));
  await new Promise((r) => setTimeout(r, 10));
  expect(answer()).toEqual({ jsonrpc: "2.0", id: "f1", result: {} });
  expect(pushed).toBe(14);
});

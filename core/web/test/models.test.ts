// The model picker's catalog on GET /api/models: the active provider's priced models, listed by vendor with the newest version
// of each family first, and a list that isn't ready yet reads as no list (the picker then offers its recommended models).
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { resetModelCatalogForTest, useModelCatalog } from "../src/useModelCatalog";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const model = (id: string, name: string, p: { in: number; cachedIn: number; out: number; output: number }, o: { created?: string; context?: number; tools?: boolean; reasoning?: boolean } = {}) => ({ id, name, ...p, context: o.context ?? null, created: o.created ?? null, tools: o.tools ?? true, reasoning: o.reasoning ?? false });
// Newest first, as the kernel serves it.
const models = [
  model("openai/gpt-6.2-sol", "OpenAI: GPT-6.2 Sol", { in: 3, cachedIn: 0, out: 12, output: 64000 }, { created: "2026-11-20T00:00:00.000Z", context: 1_000_000, reasoning: true }),
  model("openai/gpt-6.1-sol", "OpenAI: GPT-6.1 Sol", { in: 2.5, cachedIn: 0.25, out: 10, output: 32000 }, { created: "2026-10-01T00:00:00.000Z", context: 400_000 }),
  model("~openai/gpt-luna-latest", "OpenAI: GPT Luna Latest", { in: 0.5, cachedIn: 0.05, out: 2, output: 16000 }),
  model("z-ai/glm-5.3", "Z.ai: GLM 5.3", { in: 0.4, cachedIn: 0, out: 1.5, output: 8000 }, { tools: false }),
];

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  resetModelCatalogForTest();
});

describe("model catalog", () => {
  it("reads the active provider's catalog from /api/models, and no list while the kernel says not_ready", async () => {
    let ready = false;
    const calls: string[] = [];
    stubGlobal("fetch", vi.fn(async (path: string) => {
      calls.push(path);
      return ready ? { ok: true, status: 200, text: async () => JSON.stringify({ provider: "openrouter", models }) } : { ok: false, status: 503, text: async () => JSON.stringify({ code: "not_ready", why: "the model list isn't loaded yet; try again in a moment" }) };
    }));
    let seen: ReturnType<typeof useModelCatalog> | undefined;
    const Probe = () => ((seen = useModelCatalog("openrouter")), null);
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(Probe)));
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    expect(calls).toEqual(["/api/models"]);
    expect(seen![0]).toEqual([]);
    ready = true;
    // The failed read is retried at most once a minute: a picker that opens inside that minute keeps the empty list.
    await act(async () => seen![1]());
    expect(calls).toHaveLength(1);
  });

});

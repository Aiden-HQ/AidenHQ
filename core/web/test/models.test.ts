// The model picker's catalog on GET /api/models: the active provider's priced models, listed by vendor with the newest version
// of each family first, and a list that isn't ready yet reads as no list (the picker then offers its recommended models).
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { contextText, listing, priceText } from "../src/shared/model-catalog";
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
  it("lists recommended, aliases, then each vendor with its newest version, older ones behind a toggle", () => {
    const l = listing({ catalog: models, recommended: ["z-ai/glm-5.3"], query: "", showOlder: false });
    expect(l.sections.map((s) => s.title)).toEqual(["Recommended", "Latest aliases", "openai"]);
    expect(l.sections.find((s) => s.title === "openai")!.rows.map((r) => r.id)).toEqual(["openai/gpt-6.2-sol"]);
    expect(l.older).toBe(1);
    expect(listing({ catalog: models, recommended: [], query: "", showOlder: true }).sections.find((s) => s.title === "openai")!.rows.map((r) => r.id)).toEqual(["openai/gpt-6.2-sol", "openai/gpt-6.1-sol"]);
    expect(listing({ catalog: models, recommended: [], accepts: { provider: "z-ai" }, query: "", showOlder: false }).sections.map((s) => s.title)).toEqual(["z-ai"]);
    expect(priceText(models[1]!)).toBe("$2.5 / $10");
  });

  it("keeps only tool-calling models for an engine that needs them, finds a model by its name, and says its context", () => {
    const rows = (q: string, accepts = {}) => listing({ catalog: models, recommended: [], accepts, query: q, showOlder: true }).sections.flatMap((s) => s.rows.map((r) => r.id));
    expect(rows("", { tools: true })).not.toContain("z-ai/glm-5.3");
    expect(rows("", {})).toContain("z-ai/glm-5.3");
    expect(rows("luna latest")).toEqual(["~openai/gpt-luna-latest"]);
    expect(contextText(1_000_000)).toBe("1M");
    expect(contextText(400_000)).toBe("400k");
  });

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

  it("never offers a provider's list to a caller on another provider, and keeps each provider's own list", async () => {
    let active = "openrouter";
    let gate: Promise<void> = Promise.resolve();
    const calls: string[] = [];
    stubGlobal("fetch", vi.fn(async (path: string) => {
      calls.push(path);
      await gate;
      return { ok: true, status: 200, text: async () => JSON.stringify({ provider: active, models: active === "openrouter" ? models : [models[3]] }) };
    }));
    let seen: ReturnType<typeof useModelCatalog> | undefined;
    const Probe = ({ provider }: { provider: string }) => ((seen = useModelCatalog(provider)), null);
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    await act(async () => root!.render(createElement(Probe, { provider: "openrouter" })));
    await settle();
    expect(seen![0]!.map((m) => m.id)).toEqual(models.map((m) => m.id));
    // The owner switches provider: the picker must not show OpenRouter's models for the new one.
    active = "chatgpt";
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    await act(async () => root!.render(createElement(Probe, { provider: "chatgpt" })));
    expect(seen![0]).toBeNull();
    release();
    await settle();
    expect(seen![0]!.map((m) => m.id)).toEqual(["z-ai/glm-5.3"]);
    expect(calls).toHaveLength(2);
    // Back again: OpenRouter's list is still kept, with no new read.
    await act(async () => root!.render(createElement(Probe, { provider: "openrouter" })));
    expect(seen![0]!.map((m) => m.id)).toEqual(models.map((m) => m.id));
    expect(calls).toHaveLength(2);
    // A caller whose provider is not the kernel's active one gets no list (the switch hasn't reached it yet).
    await act(async () => root!.render(createElement(Probe, { provider: "claude" })));
    await settle();
    expect(seen![0]).toEqual([]);
  });
});

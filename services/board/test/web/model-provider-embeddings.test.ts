// Settings > Model provider (web/src/ModelProvider.tsx): when the active provider serves no embeddings, the page says task search
// is keyword-only; when it serves them, it says nothing.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModelProviderPage } from "../../web/src/ModelProvider";
import type { ModelProviderView } from "../../src/settings-provider";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const view = (embeddings: boolean): ModelProviderView => ({
  provider: "chatgpt", label: "ChatGPT", account: null,
  picks: { default: { model: "gpt-6-luna", effort: "" }, checker: { model: "gpt-6-luna", effort: "" }, advisor: { model: "gpt-6-luna", effort: "" } },
  embeddings, state: "ready", switch: { state: "idle" }, others: [],
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const mount = async (v: ModelProviderView) => {
  stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/model-provider") return json(v);
    if (path.startsWith("/api/model-catalog")) return json({ models: [], provider: v.provider });
    return json({});
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(ModelProviderPage, { session: { mode: "lan", account: { id: "u1", email: "a@b.c", name: "A", role: "admin", owner: true } } as never, onSignIn: () => {} })));
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  return el;
};

describe("Settings > Model provider's embeddings note", () => {
  it("says task search is keyword-only when the provider serves no embeddings", async () => {
    const el = await mount(view(false));
    expect(el.textContent).toContain("This provider serves no embeddings, so task search is keyword-only.");
  });
  it("shows no note when the provider serves embeddings", async () => {
    const el = await mount(view(true));
    expect(el.textContent).not.toContain("keyword-only");
  });
});

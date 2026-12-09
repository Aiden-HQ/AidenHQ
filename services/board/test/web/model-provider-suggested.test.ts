// Settings > Model provider (web/src/ModelProvider.tsx): the kernel's suggested picks are { model, effort } objects, and the page
// reads the model id from them, so a Claude (plan) provider's page renders instead of calling shortId on an object.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModelProviderPage } from "../../web/src/ModelProvider";
import type { ModelProviderView } from "../../src/settings-provider";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const view = (): ModelProviderView => ({
  provider: "claude", label: "Claude", account: null,
  picks: { default: { model: "sonnet", effort: "medium" }, checker: { model: "sonnet", effort: "medium" }, advisor: { model: "opus", effort: "high" } },
  suggested: { default: { model: "sonnet", effort: "medium" }, checker: { model: "sonnet", effort: "medium" }, advisor: { model: "opus", effort: "high" } },
  state: "ready", switch: { state: "idle" }, others: [],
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

describe("Settings > Model provider's suggested picks", () => {
  it("renders a provider whose suggested roles are picks objects, tagging the suggested model", async () => {
    const el = await mount(view());
    expect(el.textContent).toContain("Agents and chat");
    const trigger = el.querySelector<HTMLButtonElement>(".ui-mp-trigger");
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    expect(el.textContent).toContain("Suggested");
  });
});

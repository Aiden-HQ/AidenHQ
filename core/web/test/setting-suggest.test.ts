// An address setting that names a `suggest` offers the address guessed from the owner's email domain: a press fills the field, nothing is saved until Save.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SettingsCard } from "../src/SettingsForm";
import type { SettingRow } from "../src/kernel-settings";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const row = (value: string, suggestion?: string): SettingRow =>
  ({ key: "setting:jira_url", subject: { kind: "setting", key: "jira_url" }, value, rev: 0, overridden: false, active: true, decl: { title: "Atlassian site address", type: "url", pattern: "^https://[a-z0-9-]+\\.atlassian\\.net/?$" }, ...(suggestion ? { suggestion } : {}) }) as SettingRow;

async function mount(r: SettingRow) {
  stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => "{}" })));
  stubGlobal("EventSource", class { addEventListener() {} close() {} });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(SettingsCard, { rows: [r], reload: async () => {}, onSignIn: () => {} })));
  return el;
}

describe("setting suggestion", () => {
  it("offers the guessed address while the field is empty, and a press fills it as a draft", async () => {
    const el = await mount(row("", "https://acme.atlassian.net"));
    const input = el.querySelector<HTMLInputElement>("input[aria-label='Atlassian site address']")!;
    expect(input.placeholder).toBe("https://acme.atlassian.net");
    const use = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Use https://acme.atlassian.net")!;
    await act(async () => use.click());
    expect(input.value).toBe("https://acme.atlassian.net");
    // Filled, the offer is gone and Save is the owner's next step.
    expect([...el.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Use https"))).toBe(false);
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save")?.disabled).toBe(false);
  });

  it("offers nothing once the setting holds an address, or when none was guessed", async () => {
    const held = await mount(row("https://corp.atlassian.net", "https://acme.atlassian.net"));
    expect(held.querySelector(".st-suggest")).toBeNull();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const none = await mount(row(""));
    expect(none.querySelector(".st-suggest")).toBeNull();
  });
});

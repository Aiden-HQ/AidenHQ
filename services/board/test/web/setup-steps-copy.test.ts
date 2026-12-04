// The setup steps' Copy buttons (web/src/SetupFlow.tsx Steps): one after each inline code span (a value to paste elsewhere), but
// never after a placeholder like Slack's `@handle`: Copy would put the word itself on the clipboard and the person would paste it.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Steps } from "../../web/src/SetupFlow";
import { unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
const hadClipboard = "clipboard" in navigator;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
  if (!hadClipboard) delete (navigator as { clipboard?: unknown }).clipboard;
});

const mount = async (text: string) => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(Steps, { text })));
  return el;
};

describe("the setup steps' Copy buttons", () => {
  it("offers Copy for a real value and copies exactly it", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void written.push(t) } });
    // Slack's step 3: the app-level token's scope is a value to copy.
    const el = await mount("3. Add the scope `connections:write`, press **Generate**.");
    const button = el.querySelector<HTMLButtonElement>("code + button.setup-copy");
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(written).toEqual(["connections:write"]);
  });

  it("offers no Copy after the `@handle` placeholder, so the word is never copied", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
    // modules/slack/module.yaml step 4: the handle is an example of what it looks like, not a value to paste.
    const el = await mount("4. The bot's `@handle` is fixed when the app is first installed.");
    const code = el.querySelector("code")!;
    expect((code.textContent ?? "").trim()).toBe("@handle");
    expect(code.nextElementSibling?.classList.contains("setup-copy") ?? false).toBe(false);
    expect(el.querySelector("button.setup-copy")).toBeNull();
  });
});

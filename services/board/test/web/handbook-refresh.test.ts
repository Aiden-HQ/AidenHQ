// The handbook editor (web/src/AgentHandbook.tsx) is mounted only on a read that succeeded for it: a refresh that fails
// when the owner returns to Edit keeps the old snapshot out of an editor, so it can't be saved over newer text.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AgentHandbook, type HandbookData } from "../../web/src/AgentHandbook";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const data = (text: string): HandbookData => ({
  kind: "module", main: { text, source: "module", module: "chief-of-staff", revision: "abc" }, rules: "", compiled: text, fork: null,
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};

describe("the handbook editor's refresh", () => {
  it("stays closed when the read on returning to Edit fails, and offers a retry", async () => {
    const reads = { handbook: 0 };
    stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/agents/by-key/iris/handbook") {
        reads.handbook++;
        return reads.handbook === 1 ? answer(data("first version")) : answer({ error: "kernel unavailable" }, 503);
      }
      if (path === "/api/settings/changes") return answer({ changes: [] });
      return answer({ error: `no route ${path}` }, 404);
    }));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(AgentHandbook, { agentKey: "iris", onSignIn: () => {} })));
    await settle();
    expect(el.querySelector('textarea[aria-label="Your rules"]')).toBeTruthy();

    // Another tab moved to "What it reads"; coming back re-reads, and that read fails.
    const readsTab = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "What it reads")!;
    await act(async () => readsTab.click());
    await settle();
    const editTab = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Edit")!;
    await act(async () => editTab.click());
    await settle();

    expect(reads.handbook).toBe(3);
    // The stale text is not editable: no editor, and the failure is shown with a way to read again.
    expect(el.querySelector('textarea[aria-label="Your rules"]')).toBeNull();
    expect(el.textContent).toContain("Couldn't refresh the handbook: kernel unavailable");
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent === "Try again")).toBe(true);
  });
});

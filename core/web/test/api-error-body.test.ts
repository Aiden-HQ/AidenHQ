// The kernel client's error path: a proxy's HTML error page is not the kernel's JSON, so the HTTP status decides instead of a
// parse throw. And a dialog closes only for its own close event, never for one a nested element raised.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HttpStatusError, kernel } from "../src/kernel";
import { Dialog } from "../src/ui/Dialog";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const answer = (status: number, body: string) => stubGlobal("fetch", vi.fn(async () => ({ ok: status >= 200 && status < 300, status, text: async () => body })));

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

describe("kernel on a non-JSON answer", () => {
  it("reads an HTML error page as the status, not a JSON parse error", async () => {
    answer(502, "<html><body>Bad Gateway</body></html>");
    const err = await kernel.get("/api/connections").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).status).toBe(502);
    expect((err as HttpStatusError).body.why).toContain("502");
  });

  it("still throws a parse error when a successful answer is not JSON", async () => {
    answer(200, "<html>not the kernel</html>");
    await expect(kernel.get("/api/connections")).rejects.toThrow(SyntaxError);
  });
});

describe("Dialog onClose", () => {
  it("fires for the dialog's own close, not for a close that came from inside it", async () => {
    const closed = vi.fn();
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(Dialog, { open: true, onClose: closed, title: "Outer", children: createElement("span", { id: "inner" }, "inside") })));
    const dialog = el.querySelector("dialog")!;
    await act(async () => void el.querySelector("#inner")!.dispatchEvent(new Event("close", { bubbles: true })));
    expect(closed).not.toHaveBeenCalled();
    await act(async () => void dialog.dispatchEvent(new Event("close")));
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

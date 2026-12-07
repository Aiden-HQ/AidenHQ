// Settings' Phone app card (web/src/PhoneApp.tsx): each device with its name and last good delivery, renamed in place,
// removed, and the devices tested together.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PhoneApp } from "../src/PhoneApp";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
});
const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => void (await Promise.resolve()));
};

describe("phone app card", () => {
  it("names each device and its last delivery, renames and removes one, and tests them together", async () => {
    let devices = [
      { id: "d1", label: "Pixel", created: "2026-11-01T00:00:00.000Z", last_ok: new Date(Date.now() - 3 * 3600_000).toISOString() },
      { id: "d2", label: "Old laptop", created: "2026-11-02T00:00:00.000Z", last_ok: null },
    ];
    const sent: { method: string; path: string; body: unknown }[] = [];
    stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? "GET";
        if (method !== "GET") sent.push({ method, path, body: init?.body ? JSON.parse(init.body) : undefined });
        if (method === "PATCH") devices = devices.map((d) => (path.endsWith(d.id) ? { ...d, label: (JSON.parse(init!.body!) as { label: string }).label } : d));
        if (method === "DELETE") devices = devices.filter((d) => !path.endsWith(d.id));
        const body = path === "/api/notify/test" ? { sent: true } : method === "GET" ? { key: "BKey", devices } : { ok: true };
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      }),
    );
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(PhoneApp, { owner: true, onSignIn: () => {} })));
    await flush();
    expect(el.textContent).toContain("Pixel");
    expect(el.textContent).toContain("Last delivered 3h ago");
    expect(el.textContent).toContain("Nothing delivered yet");
    const button = (word: string, nth = 0) => [...el.querySelectorAll("button")].filter((b) => b.textContent === word)[nth]!;

    await act(async () => button("Rename", 1).click());
    const input = el.querySelector<HTMLInputElement>("input[id=rename-d2]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Desk laptop");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save name").click());
    await flush();
    expect(sent[0]).toEqual({ method: "PATCH", path: "/api/push/d2", body: { label: "Desk laptop" } });
    expect(el.textContent).toContain("Desk laptop");

    await act(async () => button("Remove", 0).click());
    // A removal asks once, and Keep leaves the device as it was.
    await act(async () => button("Keep").click());
    expect(sent).toHaveLength(1);
    await act(async () => button("Remove", 0).click());
    await act(async () => button("Remove Pixel").click());
    await flush();
    expect(sent[1]).toMatchObject({ method: "DELETE", path: "/api/push/d1" });
    expect(el.textContent).not.toContain("Pixel");

    await act(async () => button("Test these devices").click());
    await flush();
    expect(sent[2]).toEqual({ method: "POST", path: "/api/notify/test", body: { transport: "channel-push" } });
    expect(el.textContent).toContain("Sent to the devices above");
  });
});

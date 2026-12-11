// Settings › System › Audit log: the rows, the person/action/date filters, keyset Load more and the empty state.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AuditView } from "../src/Audit";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

const people = [
  { id: "u1", email: "alex@example.com", name: "Alex" },
  { id: "u2", email: "sam@example.com", name: "Sam" },
];
const row = (position: string, over: Record<string, unknown> = {}) => ({
  position,
  at: "2026-12-10T08:00:00.000Z",
  person: people[0],
  action: "account.disabled",
  target: "sam@example.com",
  detail: "Turned off",
  ...over,
});
const page = (rows: unknown[], actions = ["account.disabled", "ops.audit"]) => ({ rows, people, actions, windowDays: 14 });

type Sent = { path: string; params: URLSearchParams };
function kernel(pages: unknown[]): Sent[] {
  const sent: Sent[] = [];
  let next = 0;
  stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      const url = new URL(path, "http://x");
      sent.push({ path: url.pathname, params: url.searchParams });
      const body = pages[Math.min(next++, pages.length - 1)];
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }),
  );
  return sent;
}
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 5)))); };
async function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(AuditView, { onSignIn: () => {} })));
  await settle();
  return el;
}
const select = async (el: Element, label: string, value: string) => {
  const s = el.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(s, value);
    s.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
};
const fill = async (el: Element, label: string, value: string) => {
  const i = el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(i, value);
    i.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};
const button = (el: Element, word: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === word) as HTMLButtonElement | undefined;

describe("Audit log", () => {
  it("shows time, person, action, target and detail, with Operator for an ops event", async () => {
    kernel([page([row("9"), row("8", { person: null, action: "ops.audit", target: "pause", detail: "auditor · ok" })])]);
    const el = await mount();
    expect(el.textContent).toContain("Alex");
    expect(el.textContent).toContain("Account turned off");
    expect(el.textContent).toContain("sam@example.com");
    expect(el.textContent).toContain("Turned off");
    expect(el.textContent).toContain("Operator");
    expect(el.textContent).toContain("pause");
    expect(el.textContent).toContain("This log keeps the event log's 14-day window.");
    expect(el.querySelectorAll("tbody tr")).toHaveLength(2);
  });

  it("narrows by person, action and dates, and sends the cursor with Load more", async () => {
    const first = page(Array.from({ length: 100 }, (_, i) => row(String(100 - i))));
    const sent = kernel([first, page([row("0", { action: "comment.added" })]), page([row("7")])]);
    const el = await mount();
    expect(sent[0]!.params.get("limit")).toBe("100");
    expect(sent[0]!.params.has("person")).toBe(false);
    expect(button(el, "Load more")).toBeDefined();
    await act(async () => button(el, "Load more")!.click());
    await settle();
    expect(sent[1]!.params.get("after")).toBe("1");
    expect(button(el, "Load more")).toBeUndefined();
    // Filters keep their own query and start again from the newest row.
    await select(el, "Person", "u2");
    expect(sent[2]!.params.get("person")).toBe("u2");
    expect(sent[2]!.params.has("after")).toBe(false);
    await select(el, "Action", "account.disabled");
    expect(sent[3]!.params.get("action")).toBe("account.disabled");
    await fill(el, "From date", "2026-12-01");
    expect(sent[4]!.params.get("from")).toBe(new Date(2026, 11, 1).toISOString());
    await fill(el, "To date", "2026-12-10");
    expect(sent[5]!.params.get("to")).toBe(new Date(2026, 11, 11).toISOString());
  });

  it("says there is nothing in the window, and that nothing matches a filter", async () => {
    kernel([page([]), page([])]);
    const el = await mount();
    expect(el.textContent).toContain("No actions in this window yet.");
    await select(el, "Action", "ops.audit");
    expect(el.textContent).toContain("No actions match these filters.");
  });
});

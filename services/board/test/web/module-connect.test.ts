// The one Connect dialog's per-connect values (web/src/Connect.tsx): a saved address is in use once the proxy reports it (not
// only a moved `since`), and an address edit continues to the vendor, since a token bound to the old address can still read ok.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConnectDialog } from "../../web/src/Connect";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const sleep = { ms: [] as number[] };
const real = globalThis.setTimeout;
const until = (ms: number) => new Promise<void>((r) => real(r, ms));

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
  vi.restoreAllMocks();
  sleep.ms = [];
});
const flush = async () => {
  for (let i = 0; i < 20; i++) await act(async () => void (await until(5)));
};

const old = "https://app.lightdash.cloud/api/v1/mcp";
const saved = "https://acme-old.lightdash.cloud/api/v1/mcp";
const pattern = "^https://[a-z0-9-]+(\\.[a-z0-9-]+)*\\.lightdash\\.cloud/api/v1/mcp/?$";
// Its status: `address` is where the proxy's session is; `since` moves on anything (an auth-state change included). `grew` flips
// the address to the one saved on the first poll ahead of the restart, and to it again after (a fixed delay).
const view = (address: string | null, since: string, asks: boolean) => ({ id: "lightdash", label: "Lightdash", connect: "/lightdash/connect", configured: true, asks, since, state: asks ? "missing" : "ok", fields: [{ secret: "lightdash_mcp_url", label: "Lightdash MCP address", pattern, address: true as const, ...(asks ? {} : { value: saved }) }], scopes: null, via: "callback" as const, canPaste: false, redirect: null, landed: null, preflight: null, mode: "redirect" as const, ...(address === null ? {} : { address }) });
let calls = 0;
const signIn = (first: ReturnType<typeof view>, then: () => ReturnType<typeof view>) => {
  calls++;
  return calls <= 1 ? first : then();
};

const run = async (first: ReturnType<typeof view>, then: () => ReturnType<typeof view>, type = "") => {
  calls = 0;
  const sent: string[] = [];
  stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const p = new URL(String(url), "http://board").pathname;
    if (p === "/api/sign-ins/lightdash" && (init?.method ?? "GET") === "GET") return { ok: true, status: 200, text: async () => JSON.stringify(signIn(first, then)) };
    if (p === "/api/sign-ins/lightdash/secret") { sent.push(String(JSON.parse(init!.body!).value)); return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) }; }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no such route" }) };
  }));
  stubGlobal("open", vi.fn(() => ({ location: { href: "" }, close: () => {} })));
  // The dialog's waits (2 s polls) resolve at once: the sequence is what is tested, not the clock.
  const fast = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => { sleep.ms.push(ms ?? 0); return fast(fn, 0); }) as never);
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  const closed: boolean[] = [];
  await act(async () => root!.render(createElement(ConnectDialog, { c: { id: "lightdash", label: "Lightdash", signIn: { state: "ok", offer: undefined, fields: [], mode: undefined } as never }, error: null, onClose: () => void closed.push(true) })));
  await flush();
  const input = el.querySelector<HTMLInputElement>("input")!;
  if (type) await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, type);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const connect = [...el.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.nextElementSibling as HTMLButtonElement;
  const before = el.textContent ?? "";
  await act(async () => connect.click());
  await flush();
  return { sent, closed, el, before };
};

describe("the Connect dialog's per-connect address", () => {
  it("waits until the proxy reports the saved address: a moved `since` alone doesn't count", async () => {
    // The old proxy's `since` moves (a background call marked the old token expired) while it still reports the old address.
    const { sent, closed } = await run(view(saved, "2026-12-03T00:00:00Z", false), () => view(old, "2026-12-03T00:01:00Z", false), "https://acme.lightdash.cloud/api/v1/mcp");
    // It saved the edit and kept waiting through the moved `since`, then let it start once the address came back.
    expect(sent).toEqual(["https://acme.lightdash.cloud/api/v1/mcp"]);
    expect(sleep.ms.filter((ms) => ms === 2000).length).toBeGreaterThan(0);
    expect(closed).toEqual([]);
  });

  it("continues to the vendor after an address edit: a token bound to the old address reads ok and doesn't close it", async () => {
    const { closed, el } = await run(view(saved, "2026-12-03T00:00:00Z", false), () => view("https://acme.lightdash.cloud/api/v1/mcp", "2026-12-03T00:01:00Z", false), "https://acme.lightdash.cloud/api/v1/mcp");
    expect(closed).toEqual([]);
    // Its Connect is offered again (the vendor's sign-in is open, not Connected): the dialog holds the step.
    expect(el.textContent).toContain("Cancel");
    expect(el.textContent).toContain("Connect");
  });

  it("closes at once for an unchanged address: nothing to save, and the vendor's own connect decides", async () => {
    // Unchanged: no save; the tab opens and the dialog waits on the vendor (which lands by itself).
    const { sent, closed, el } = await run(view(saved, "2026-12-03T00:00:00Z", false), () => view(saved, "2026-12-03T00:00:00Z", false));
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);
    expect(el.textContent).toContain("Cancel");
  });

  it("does not save or send an untouched guess: the suggestion is a placeholder, and the dialog says it is unverified", async () => {
    // A fresh address at acme.com, no saved value: the guess is only a placeholder (the company may not own that host).
    const guess = "https://acme.lightdash.cloud/api/v1/mcp";
    const fresh = () => ({ ...view(null, "2026-12-03T00:00:00Z", true), fields: [{ secret: "lightdash_mcp_url", label: "Lightdash MCP address", pattern, address: true as const, suggested: guess }] });
    const { sent, closed, el, before } = await run(fresh(), fresh);
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);
    expect(el.querySelector<HTMLInputElement>("input")!.placeholder).toBe(guess);
    // The guess is a placeholder, never a value: nothing is saved, and the field says where it came from and that it is unverified.
    expect(el.querySelector<HTMLInputElement>("input")!.value).toBe("");
    expect(before).toContain("not verified as your company's");
  });
});

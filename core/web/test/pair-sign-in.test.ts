// Connect for an adapter's pairing (DeviceSignIn on the kernel's Board API): the QR code, the two-step password, the code typed in
// the vendor's app, and a link that ends. The password goes to the pair route and nowhere else.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DeviceSignIn } from "../src/Connect";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const real = globalThis.setTimeout;
const until = (ms: number) => new Promise<void>((r) => real(r, ms));
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
  vi.restoreAllMocks();
});
const flush = async () => {
  for (let i = 0; i < 20; i++) await act(async () => void (await until(5)));
};

type Answer = [number, unknown];
async function open(routes: Record<string, (body: unknown) => Answer>, phone = false) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const path = new URL(String(url), "http://board").pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ method, path, body });
    const [status, json] = routes[`${method} ${path}`]?.(body) ?? [404, { code: "nope", why: "no such route" }];
    return { ok: status < 400, status, text: async () => JSON.stringify(json) };
  }));
  // The dialog's 2 s polls run at once: the sequence is what is tested, not the clock.
  const poll = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => poll(fn, 5)) as never);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  let closed = false;
  act(() => root!.render(createElement(DeviceSignIn, { c: { id: "telegram_account", label: "Telegram", signIn: null }, label: "Telegram", phone, onClose: () => void (closed = true) })));
  await flush();
  return { el, sent, closed: () => closed };
}
const C = "/api/connections/telegram_account";
const step = (kind: string, value?: string) => ({ state: "waiting", step: { kind, ...(value ? { value } : {}) } });

describe("pairing", () => {
  it("shows the QR code, asks for the two-step password, and closes once linked", async () => {
    let phase = 0;
    const d = await open({
      [`POST ${C}/connect`]: () => [200, { pair: { kind: "qr", value: "tg://login?token=1", expiresAt: Date.now() + 300_000, interval: 2 } }],
      [`GET ${C}/pair`]: () => [200, phase === 0 ? step("qr", "tg://login?token=2") : phase === 1 ? { state: "waiting", step: { kind: "password_needed", label: "Two-step verification password", hint: "pet" } } : { state: "linked", account: "telegram:42" }],
      [`POST ${C}/pair/submit`]: (b) => (((b as { value: string }).value === "right horse") ? ((phase = 2), [200, { ok: true }]) : [422, { code: "adapter_refused", why: "PASSWORD_HASH_INVALID" }]),
    });
    expect(d.el.querySelector("svg.devsign-qr")).not.toBeNull();
    phase = 1;
    await flush();
    const input = d.el.querySelector<HTMLInputElement>("input[type=password]")!;
    expect(d.el.textContent).toContain("Two-step verification password");
    expect(d.el.textContent).toContain("Hint: pet");
    const type = async (v: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => d.el.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      await flush();
    };
    await type("wrong guess");
    expect(d.el.textContent).toContain("PASSWORD_HASH_INVALID");
    expect(d.closed()).toBe(false);
    await type("right horse");
    expect(d.closed()).toBe(true);
    // The password went to the pair route, once each, and into no other request.
    expect(d.sent.filter((s) => JSON.stringify(s.body ?? "").includes("horse")).map((s) => s.path)).toEqual([`${C}/pair/submit`]);
  });

  it("says why a link ended and offers a new code", async () => {
    const d = await open({
      [`POST ${C}/connect`]: () => [200, { pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } }],
      [`GET ${C}/pair`]: () => [200, { state: "failed", why: "The sign-in took too long: press Connect again." }],
    });
    expect(d.el.textContent).toContain("The sign-in took too long");
    expect(d.el.textContent).toContain("Get a new code");
  });

  it("links by a code typed in the vendor's app for the owner's number", async () => {
    const d = await open(
      {
        [`POST ${C}/connect`]: (b) => [200, { pair: (b as { phone?: string }).phone ? { kind: "code", value: "ABCD-EFGH", expiresAt: Date.now() + 160_000 } : { kind: "qr", value: "tg://login?token=1", interval: 2 } }],
        [`GET ${C}/pair`]: () => [200, step("qr", "tg://login?token=2")],
      },
      true,
    );
    await act(async () => [...d.el.querySelectorAll("button")].find((b) => b.textContent?.includes("phone number"))!.click());
    const number = d.el.querySelector<HTMLInputElement>("input[type=tel]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(number, "+44 7700 900123");
      number.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...d.el.querySelectorAll("button")].find((b) => b.textContent?.includes("Get a code"))!.click());
    await flush();
    expect(d.el.querySelector("output")?.textContent).toBe("ABCD-EFGH");
    expect(d.sent.find((s) => s.body && (s.body as { phone?: string }).phone)?.body).toEqual({ phone: "+447700900123" });
  });
});

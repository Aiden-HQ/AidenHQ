// Connect for an adapter's pairing (DeviceSignIn on the kernel's Board API): the QR code, the two-step password, the code typed in
// the vendor's app, and a link that ends. The password goes to the pair route and nowhere else.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { DeviceSignIn } from "../src/Connect";
import { stubGlobal } from "./stubs";
import { mountNode, typeInto } from "./render";

const real = globalThis.setTimeout;
const until = (ms: number) => new Promise<void>((r) => real(r, ms));
afterEach(() => vi.restoreAllMocks());
const flush = async () => {
  for (let i = 0; i < 20; i++) await act(async () => void (await until(5)));
};

type Answer = [number, unknown] | Promise<[number, unknown]>;
async function open(routes: Record<string, (body: unknown) => Answer>, phone = false) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const path = new URL(String(url), "http://board").pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    sent.push({ method, path, body });
    const [status, json] = await (routes[`${method} ${path}`]?.(body) ?? [404, { code: "nope", why: "no such route" }]);
    return { ok: status < 400, status, text: async () => JSON.stringify(json) };
  }));
  // The dialog's 2 s polls run at once: the sequence is what is tested, not the clock.
  const poll = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => poll(fn, 5)) as never);
  let closed = false;
  const el = await mountNode(createElement(DeviceSignIn, { c: { id: "telegram_account", label: "Telegram" }, label: "Telegram", phone, onClose: () => void (closed = true) }));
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
      await typeInto(input, v);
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
    await typeInto(number, "+44 7700 900123");
    await act(async () => [...d.el.querySelectorAll("button")].find((b) => b.textContent?.includes("Get a code"))!.click());
    await flush();
    expect(d.el.querySelector("output")?.textContent).toBe("ABCD-EFGH");
    expect(d.sent.find((s) => s.body && (s.body as { phone?: string }).phone)?.body).toMatchObject({ phone: "+447700900123" });
  });

  it("says the service is starting, follows with the code by itself, and offers Try again when the start fails", async () => {
    let up = false;
    let failed = true;
    const d = await open({
      [`POST ${C}/connect`]: () => [200, up ? { pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } } : { starting: true }],
      [`GET ${C}/pair`]: () => [200, up ? step("qr") : failed ? { state: "start_failed", why: "It didn't start: its image could not be pulled" } : { state: "starting" }],
    });
    const button = (label: string) => [...d.el.querySelectorAll("button")].find((b) => b.textContent === label);
    expect(d.el.textContent).toContain("It didn't start: its image could not be pulled");
    failed = false;
    await act(async () => button("Try again")!.click());
    await flush();
    expect(d.el.textContent).toContain("Starting up.");
    up = true;
    await flush();
    expect(d.el.querySelector("svg.devsign-qr")).not.toBeNull();
  });

  it("offers a new code when the adapter stops answering mid-pairing and stays gone", async () => {
    let gone = false;
    const d = await open({
      [`POST ${C}/connect`]: () => [200, { pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } }],
      [`GET ${C}/pair`]: () => [200, gone ? { state: "start_failed", why: "It didn't start within 2 minutes." } : step("qr")],
    });
    gone = true;
    await flush();
    expect(d.el.querySelector("svg.devsign-qr")).not.toBeNull();
    const at = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => at + 61_000);
    await flush();
    expect(d.el.textContent).toContain("Couldn't check the sign-in.");
  });

  it("asks for the start one request at a time, so one late ready reply shows one code", async () => {
    let up = false;
    const held: (() => void)[] = [];
    const d = await open({
      [`POST ${C}/connect`]: () => [200, up ? { pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } } : { starting: true }],
      [`GET ${C}/pair`]: () => (up ? [200, step("qr")] : new Promise<[number, unknown]>((answer) => held.push(() => answer([200, step("qr")])))),
    });
    // Several intervals pass while the first request is slow.
    await flush();
    expect(held.length).toBe(1);
    up = true;
    await act(async () => held.forEach((answer) => answer()));
    await flush();
    expect(d.sent.filter((s) => s.path === `${C}/connect`)).toHaveLength(2);
    expect(d.el.querySelector("svg.devsign-qr")).not.toBeNull();
  });

  it("asks again when a startup request never answers", async () => {
    let asked = 0;
    let up = false;
    const d = await open({
      [`POST ${C}/connect`]: () => [200, up ? { pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } } : { starting: true }],
      [`GET ${C}/pair`]: () => (++asked === 1 ? new Promise<[number, unknown]>(() => {}) : [200, step("qr")]),
    });
    up = true;
    const at = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => at + 11_000);
    await flush();
    expect(d.el.querySelector("svg.devsign-qr")).not.toBeNull();
  });
});

// The one Connect dialog's per-connect values (web/src/Connect.tsx): a saved address is in use once its services restarted after
// the save, and an address edit continues to the vendor, since a token bound to the old address can still read ok.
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

const saved = "https://acme-old.lightdash.cloud/api/v1/mcp";
const pattern = "^https://[a-z0-9-]+(\\.[a-z0-9-]+)*\\.lightdash\\.cloud/api/v1/mcp/?$";
// Its view: `restarted` is, per field, when the services its save restarts last read it (the save answers `saved`, below).
const SAVED = "2026-12-03T00:00:30.000Z";
const view = (restarted: string, asks: boolean) => ({ id: "lightdash", label: "Lightdash", connect: "/lightdash/connect", configured: true, asks, restarted: { lightdash_mcp_url: restarted }, state: asks ? "missing" : "ok", fields: [{ secret: "lightdash_mcp_url", label: "Lightdash MCP address", pattern, address: true as const, ...(asks ? {} : { value: saved }) }], scopes: null, via: "callback" as const, canPaste: false, redirect: null, landed: null, preflight: null, mode: "redirect" as const });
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
    if (p === "/api/sign-ins/lightdash/secret") { sent.push(String(JSON.parse(init!.body!).value)); return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, saved: SAVED }) }; }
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
  it("waits until its services restarted after the save: an old one already set up doesn't count", async () => {
    // The first polls answer set up with a restart from before the save, then one from after it.
    let polls = 0;
    const { sent, closed } = await run(view("2026-12-03T00:00:00.000Z", false), () => view(++polls < 3 ? "2026-12-03T00:00:00.000Z" : "2026-12-03T00:01:00.000Z", false), "https://acme.lightdash.cloud/api/v1/mcp");
    // It saved the edit and kept polling until the restart after the save, then went on to the vendor.
    expect(sent).toEqual(["https://acme.lightdash.cloud/api/v1/mcp"]);
    expect(sleep.ms.filter((ms) => ms === 2000).length).toBeGreaterThanOrEqual(3);
    expect(closed).toEqual([]);
  });

  it("continues to the vendor after an address edit: a token bound to the old address reads ok and doesn't close it", async () => {
    const { closed, el } = await run(view("2026-12-03T00:00:00.000Z", false), () => view("2026-12-03T00:01:00.000Z", false), "https://acme.lightdash.cloud/api/v1/mcp");
    expect(closed).toEqual([]);
    // Its Connect is offered again (the vendor's sign-in is open, not Connected): the dialog holds the step.
    expect(el.textContent).toContain("Cancel");
    expect(el.textContent).toContain("Connect");
  });

  it("closes at once for an unchanged address: nothing to save, and the vendor's own connect decides", async () => {
    // Unchanged: no save; the tab opens and the dialog waits on the vendor (which lands by itself).
    const { sent, closed, el } = await run(view("2026-12-03T00:00:00.000Z", false), () => view("2026-12-03T00:00:00.000Z", false));
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);
    expect(el.textContent).toContain("Cancel");
  });

  it("does not save or send an untouched guess: the suggestion is a placeholder, and the dialog says it is unverified", async () => {
    // A fresh address at acme.com, no saved value: the guess is only a placeholder (the company may not own that host).
    const guess = "https://acme.lightdash.cloud/api/v1/mcp";
    const fresh = () => ({ ...view("2026-12-03T00:00:00.000Z", true), fields: [{ secret: "lightdash_mcp_url", label: "Lightdash MCP address", pattern, address: true as const, suggested: guess }] });
    const { sent, closed, el, before } = await run(fresh(), fresh);
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);
    expect(el.querySelector<HTMLInputElement>("input")!.placeholder).toBe(guess);
    // The guess is a placeholder, never a value: nothing is saved, and the field says where it came from and that it is unverified.
    expect(el.querySelector<HTMLInputElement>("input")!.value).toBe("");
    expect(before).toContain("not verified as your company's");
  });
});

describe("the Connect dialog's device sign-in", () => {
  it("keeps a saved address editable and starts the code only once Connect confirms it", async () => {
    const v = { ...view("2026-12-03T00:00:00.000Z", false), mode: "device" as const };
    const paths: string[] = [];
    stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
      const path = new URL(String(url), "http://board").pathname;
      const method = init?.method ?? "GET";
      paths.push(`${method} ${path}`);
      if (path === "/api/sign-ins/lightdash" && method === "GET") return { ok: true, status: 200, text: async () => JSON.stringify(v) };
      if (path === "/api/sign-ins/lightdash/device" && method === "POST") return { ok: true, status: 200, text: async () => JSON.stringify({ user_code: "ABCD", verification_uri: "https://primer.example.com/device", expires_in: 600, interval: 5 }) };
      if (path === "/api/sign-ins/lightdash/device" && method === "GET") return { ok: true, status: 200, text: async () => JSON.stringify({ state: "pending" }) };
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no such route" }) };
    }));
    stubGlobal("open", vi.fn(() => ({ location: { href: "" }, close: () => {} })));
    const fast = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => { sleep.ms.push(ms ?? 0); return fast(fn, 0); }) as never);
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ConnectDialog, { c: { id: "lightdash", label: "Lightdash", signIn: { state: "ok", offer: undefined, fields: [], mode: undefined } as never }, error: null, onClose: () => {} })));
    await flush();
    // The saved address is still the dialog's first step, so a wrong hosted Primer can be corrected before the device code.
    expect(el.querySelector<HTMLInputElement>("input")?.value).toBe(saved);
    expect(paths).not.toContain("POST /api/sign-ins/lightdash/device");
    const connect = [...el.querySelectorAll("button")].find((b) => b.textContent === "Connect") as HTMLButtonElement;
    await act(async () => connect.click());
    await flush();
    expect(paths).toContain("POST /api/sign-ins/lightdash/device");
    expect(el.querySelector("output")?.textContent).toBe("ABCD");
  });

  it("keeps a QR sign-in's credential fields ahead of its code", async () => {
    const v = { ...view("2026-12-03T00:00:00.000Z", true), id: "telegram", label: "Telegram", connect: "/telegram/connect", mode: "qr" as const, fields: [{ secret: "telegram_api_id", label: "Telegram app id", pattern: "^[0-9]+$" }] };
    const paths: string[] = [];
    stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
      const path = new URL(String(url), "http://board").pathname;
      paths.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/sign-ins/telegram" && (init?.method ?? "GET") === "GET") return { ok: true, status: 200, text: async () => JSON.stringify(v) };
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no such route" }) };
    }));
    stubGlobal("open", vi.fn(() => ({ location: { href: "" }, close: () => {} })));
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ConnectDialog, { c: { id: "telegram", label: "Telegram", signIn: { state: "missing", offer: undefined, fields: [], mode: undefined } as never }, error: null, onClose: () => {} })));
    await flush();
    // Telegram refuses the QR sign-in without its app id and hash, so they are asked first, as they were before the device change.
    expect(el.textContent).toContain("Telegram app id");
    expect(el.querySelector("input")).not.toBeNull();
    expect(paths.some((p) => p.includes("/device"))).toBe(false);
  });

  it("does not offer a scope picker that the fixed device grant cannot honour", async () => {
    const v = { ...view("2026-12-03T00:00:00.000Z", false), mode: "device" as const, scopes: { supported: ["read", "write", "share"], recommended: ["read", "write", "share"] } };
    stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
      const path = new URL(String(url), "http://board").pathname;
      if (path === "/api/sign-ins/lightdash" && (init?.method ?? "GET") === "GET") return { ok: true, status: 200, text: async () => JSON.stringify(v) };
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no such route" }) };
    }));
    stubGlobal("open", vi.fn(() => ({ location: { href: "" }, close: () => {} })));
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ConnectDialog, { c: { id: "lightdash", label: "Lightdash", signIn: { state: "ok", offer: true, fields: [], mode: undefined } as never }, error: null, onClose: () => {} })));
    await flush();
    // The device flow always asks read, write and share: showing a picker would promise a narrower grant it cannot make.
    expect(el.querySelectorAll("input[type=checkbox]")).toHaveLength(0);
    expect(el.querySelector<HTMLInputElement>("input")?.value).toBe(saved);
  });
});

describe("the Connect dialog's picker", () => {
  // A saved sign-in whose token response omitted `scope`: `granted` is absent, and the recommended set now includes a write.
  const offer = { supported: ["read:me", "read:jira:agent-interface", "write:jira:agent-interface"], recommended: ["read:me", "read:jira:agent-interface", "write:jira:agent-interface"] };
  const mount = async (state: string) => {
    const v = { ...view("2026-12-03T00:00:00.000Z", false), id: "jira", label: "Jira", connect: "/jira/connect", state, scopes: offer, fields: [], asks: false };
    const sent: string[] = [];
    stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
      const path = new URL(String(url), "http://board").pathname;
      if (path === "/api/sign-ins/jira" && (init?.method ?? "GET") === "GET") return { ok: true, status: 200, text: async () => JSON.stringify(v) };
      sent.push(path);
      return { ok: true, status: 200, text: async () => JSON.stringify({ url: "https://auth.example.com/authorize" }) };
    }));
    stubGlobal("open", vi.fn(() => ({ location: { href: "" }, close: () => {} })));
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(ConnectDialog, { c: { id: "jira", label: "Jira", signIn: { state: "ok", offer: true, fields: [], mode: undefined } as never }, error: null, onClose: () => {} })));
    await flush();
    return { el, sent };
  };

  it("a saved sign-in whose grant records no scopes starts on the read scopes, so Continue is usable and asks no write", async () => {
    const { el } = await mount("ok");
    const boxes = [...el.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].map((b) => [b.parentElement!.textContent, b.checked]);
    // The read scopes are ticked, the recommended write is not: nothing the grant may not hold is pre-selected.
    expect(boxes).toEqual([["Profile", true], ["Read", true], ["Write", false]]);
    const connect = [...el.querySelectorAll("button")].find((b) => b.textContent === "Connect") as HTMLButtonElement;
    expect(connect.disabled).toBe(false);
  });
});

describe("the Connect dialog's paste way", () => {
  // A view that returns to the board's own callback: no address to paste, no "page that can't load".
  const callbackView = () => ({ ...view("2026-12-03T00:00:00.000Z", false), id: "glean", label: "Glean", connect: "/glean/connect", via: "callback" as "callback" | "loopback", redirect: null as string | null, canPaste: true, landed: null });
  const mountView = async (v: ReturnType<typeof callbackView>) => {
    stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(v) })));
    stubGlobal("open", vi.fn(() => ({ location: { href: "" }, close: () => {} })));
    const el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    // `started`: the sign-in is open in its tab, so the dialog takes the route's own step (`paste` or `wait`).
    await act(async () => root!.render(createElement(ConnectDialog, { c: { id: "glean", label: "Glean", signIn: { state: "missing", offer: undefined, fields: [], mode: undefined } as never }, error: null, started: "tab" as const, onClose: () => {} })));
    await flush();
    return el;
  };

  it("shows no paste box or unloadable-page warning when the vendor returns to the board", async () => {
    const el = await mountView(callbackView());
    expect(el.textContent).not.toContain("page that can't load");
    expect(el.querySelector<HTMLInputElement>("input")).toBeNull();
    expect(el.textContent).toContain("turns Connected by itself");
  });

  it("keeps the paste box for a loopback route", async () => {
    const el = await mountView({ ...callbackView(), via: "loopback", redirect: "http://localhost:3121/glean/callback" });
    expect(el.textContent).toContain("page that can't load");
    expect(el.querySelector<HTMLInputElement>("input")?.placeholder).toBe("http://localhost:3121/glean/callback?code=…");
  });
});

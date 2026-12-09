// The sign-in page (SignIn.tsx): password, then an authenticator code or a backup code, in one form; a wrong answer says so
// in the form (the kernel's 401 is not "signed out" here); `login: oidc` offers one button; the consent answer carries the
// signed query back.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Consent, SignIn, nextOf } from "../src/SignIn";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const body = (data: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
// `next` is checked against the page origin, which happy-dom leaves as about:blank.
const happy = (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM;
beforeAll(() => happy.setURL("http://localhost:3000/"));
afterAll(() => happy.setURL("about:blank"));
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  location.hash = "";
  unstubAllGlobals();
});
const wait = (ms = 25) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const set = async (el: HTMLElement, label: string, v: string) => {
  const input = [...el.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
async function mount(node: ReturnType<typeof createElement>, answer: (path: string, method: string, b: any) => ReturnType<typeof body>) {
  const sent: { path: string; method: string; body: any }[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const b = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, method: init?.method ?? "GET", body: b });
    return answer(path, init?.method ?? "GET", b);
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(node));
  await wait();
  return { el, sent };
}
const submit = async (el: HTMLElement) => { await act(async () => void el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); await wait(); };

describe("sign-in", () => {
  it("sends the password and the authenticator's code, and says so in the form when they are wrong", async () => {
    const { el, sent } = await mount(createElement(SignIn), (path, method) => (path === "/api/sign-in" && method === "GET" ? body({ login: "password", issuer: null }) : body({ code: "invalid_credentials", why: "wrong" }, 401)));
    await set(el, "Email", "alex@example.com");
    await set(el, "Password", "hunter2");
    await set(el, "Authenticator code", "123456");
    await submit(el);
    expect(sent.find((s) => s.method === "POST")!.body).toEqual({ email: "alex@example.com", password: "hunter2", totp: "123456" });
    expect(el.querySelector("[role=alert]")?.textContent).toBe("The email, password or code is wrong.");
  });

  const URI = "otpauth://totp/AidenHQ:alex%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=AidenHQ";
  const link = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("First time"))!;

  it("a first sign-in enrols: the QR and secret show, then the code signs in", async () => {
    const { el, sent } = await mount(createElement(SignIn), (path, method) =>
      path === "/api/sign-in" && method === "GET" ? body({ login: "password", issuer: null })
      : path === "/api/sign-in/enroll" ? body({ uri: URI })
      : body({ ok: true }));
    await set(el, "Email", "alex@example.com");
    await set(el, "Password", "hunter2");
    await act(async () => void link(el).click());
    await wait();
    expect(sent.find((s) => s.path === "/api/sign-in/enroll")!.body).toEqual({ email: "alex@example.com", password: "hunter2" });
    expect(el.querySelector("svg[role=img]")).not.toBeNull();
    expect(el.querySelector("code")?.textContent).toBe("JBSWY3DPEHPK3PXP");
    await set(el, "Authenticator code", "654321");
    await submit(el);
    expect(sent.filter((s) => s.method === "POST").at(-1)).toMatchObject({ path: "/api/sign-in", body: { email: "alex@example.com", password: "hunter2", totp: "654321" } });
  });

  it("login oidc offers one button to the company sign-in and no password form", async () => {
    location.hash = "#/sign-in?next=%2Foauth2%2Fauthorize%3Fx%3D1";
    const { el } = await mount(createElement(SignIn), () => body({ login: "oidc", issuer: "https://id.example.com" }));
    expect(el.querySelector("form")).toBeNull();
    expect(el.textContent).not.toContain("First time");
    expect(el.querySelector("a.btn")?.getAttribute("href")).toBe("/api/sign-in/oidc?next=%2Foauth2%2Fauthorize%3Fx%3D1");
  });
});

describe("sign-in next", () => {
  it("continues to a Board page or the kernel's app handoff on this origin", () => {
    expect(nextOf(`#/sign-in?next=${encodeURIComponent("#/agents/hire")}`)).toBe("/#/agents/hire");
    expect(nextOf(`#/sign-in?next=${encodeURIComponent("/#/t/WOR-1")}`)).toBe("/#/t/WOR-1");
    expect(nextOf(`#/sign-in?next=${encodeURIComponent("/auth/app-handoff?app=notes&state=x")}`)).toBe("/auth/app-handoff?app=notes&state=x");
    expect(nextOf(`#/sign-in?next=${encodeURIComponent("/oauth2/authorize?x=1")}`)).toBe("/oauth2/authorize?x=1");
  });

});

describe("consent", () => {
  it("answers Allow with the signed query the client's redirect carried", async () => {
    location.hash = "#/consent?client_id=abc&scope=openid%20mcp&sig=xyz";
    const { el, sent } = await mount(createElement(Consent), () => body({ redirect: true, url: "about:blank" }));
    expect(el.textContent).toContain("mcp");
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Allow")!.click());
    await wait();
    expect(sent.find((s) => s.path === "/oauth2/consent")!.body).toEqual({ accept: true, oauth_query: "client_id=abc&scope=openid%20mcp&sig=xyz" });
  });

});

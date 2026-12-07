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

  it("a backup code replaces the authenticator's", async () => {
    const { el, sent } = await mount(createElement(SignIn), (path, method) => (method === "GET" ? body({ login: "password", issuer: null }) : body({ code: "invalid_credentials", why: "wrong" }, 401)));
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("backup code"))!.click());
    await set(el, "Email", "a@b.co");
    await set(el, "Password", "pw");
    await set(el, "Backup code", "abcd-efgh");
    await submit(el);
    expect(sent.find((s) => s.method === "POST")!.body).toEqual({ email: "a@b.co", password: "pw", backupCode: "abcd-efgh" });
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

  it("enrolling after choosing the backup-code mode still signs in with the authenticator's code", async () => {
    const { el, sent } = await mount(createElement(SignIn), (path, method) =>
      path === "/api/sign-in" && method === "GET" ? body({ login: "password", issuer: null })
      : path === "/api/sign-in/enroll" ? body({ uri: URI })
      : body({ ok: true }));
    await act(async () => void [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("backup code"))!.click());
    await set(el, "Email", "alex@example.com");
    await set(el, "Password", "hunter2");
    await act(async () => void link(el).click());
    await wait();
    await set(el, "Authenticator code", "654321");
    await submit(el);
    expect(sent.filter((s) => s.method === "POST").at(-1)!.body).toEqual({ email: "alex@example.com", password: "hunter2", totp: "654321" });
  });

  it("an account that already has an authenticator is told to sign in with its code", async () => {
    const { el } = await mount(createElement(SignIn), (path, method) =>
      method === "GET" ? body({ login: "password", issuer: null }) : body({ code: "invalid_credentials", why: "the email, password or code is wrong" }, 401));
    await set(el, "Email", "alex@example.com");
    await set(el, "Password", "hunter2");
    await act(async () => void link(el).click());
    await wait();
    expect(el.querySelector("[role=alert]")?.textContent).toContain("already has an authenticator: sign in with its code.");
    expect(el.querySelector("svg[role=img]")).toBeNull();
  });

  it("asks for the email and password before enrolling", async () => {
    const { el, sent } = await mount(createElement(SignIn), () => body({ login: "password", issuer: null }));
    await act(async () => void link(el).click());
    expect(el.querySelector("[role=alert]")?.textContent).toBe("Enter your email and password first.");
    expect(sent.some((s) => s.method === "POST")).toBe(false);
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

  it("ignores another site, a protocol-relative host, a script and any other path", () => {
    for (const bad of ["https://evil.example", "//evil.example", "//evil.example/auth/app-handoff", "javascript:alert(1)", "/api/tasks", "/\\evil.example"]) expect(nextOf(`#/sign-in?next=${encodeURIComponent(bad)}`)).toBeNull();
  });

  it("refuses encoded whitespace and control characters the browser would strip before parsing", () => {
    for (const bad of ["/\t/evil.example", "/\n/evil.example", "\t//evil.example", " //evil.example", "/\r/evil.example/auth/app-handoff", "/oauth2/authorize\u0000", "java\nscript:alert(1)", "/\u0085/evil.example"]) expect(nextOf(`#/sign-in?next=${encodeURIComponent(bad)}`)).toBeNull();
    expect(nextOf("#/sign-in?next=%09%2F%2Fevil.example")).toBeNull();
    expect(nextOf("#/sign-in?next=%2F%0A%2Fevil.example")).toBeNull();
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

  it("names the client and where Allow sends the browser", async () => {
    location.hash = "#/consent?client_id=abc&redirect_uri=https%3A%2F%2Fmcp.example.com%2Fcb&scope=mcp&sig=xyz";
    const { el, sent } = await mount(createElement(Consent), () => body({ name: "\u0627\u0644\u0639\u0631\u0628\u064a\u0629" }));
    expect(sent[0]?.path).toBe("/api/consent-client?client_id=abc");
    expect(el.querySelector("[aria-label='Which app']")?.textContent).toBe("App \u0627\u0644\u0639\u0631\u0628\u064a\u0629 (its own name for itself) abc · sends you back to mcp.example.com");
    // The name is isolated from the id and the host beside it.
    expect(el.querySelector("bdi")?.textContent).toBe("\u0627\u0644\u0639\u0631\u0628\u064a\u0629");
    expect([...el.querySelectorAll("code")].filter((c) => c.closest("bdi"))).toEqual([]);
  });
});

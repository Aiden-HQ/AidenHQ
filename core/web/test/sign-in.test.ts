// The sign-in page (SignIn.tsx): password, then an authenticator code or a backup code, in one form; a wrong answer says so
// in the form (the kernel's 401 is not "signed out" here); `login: oidc` offers one button; the consent answer carries the
// signed query back.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { frameApi } from "../src/kernel-frame";
import { Consent, SignIn, nextOf } from "../src/SignIn";
import { answer as reply, mountApp, settle } from "./app-fixture";
import { stubGlobal } from "./stubs";
import { fakeEvents, renderView, typeInto } from "./render";

const body = (data: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
// `next` is checked against the page origin, which happy-dom leaves as about:blank.
const happy = (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM;
beforeAll(() => happy.setURL("http://localhost:3000/"));
afterAll(() => happy.setURL("about:blank"));
afterEach(() => vi.restoreAllMocks());
const wait = (ms = 25) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const set = async (el: HTMLElement, label: string, v: string) => {
  const input = [...el.querySelectorAll<HTMLInputElement>("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
  await typeInto(input, v);
};
async function mount(node: ReturnType<typeof createElement>, answer: (path: string, method: string, b: any) => ReturnType<typeof body>) {
  return renderView(node, answer);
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

describe("a member and an invitation", () => {
  it("a signed-in member's session read is the member's screen, not a connectivity error", async () => {
    stubGlobal("fetch", vi.fn(async () => body({ code: "not_owner", why: "only the owner uses the board" }, 403)));
    expect(await frameApi.session()).toMatchObject({ role: "member" });
    // Any other refusal is still an error.
    stubGlobal("fetch", vi.fn(async () => body({ code: "boom", why: "nope" }, 500)));
    await expect(frameApi.session()).rejects.toThrow("nope");
  });

  it("signing in from an invitation page does not return to the spent invitation", async () => {
    location.hash = "#/invite/abc123";
    const replaced = vi.spyOn(history, "replaceState");
    const { el } = await mount(createElement(SignIn), (_path, method) => (method === "POST" ? body({ ok: true }) : body({ login: "password", issuer: null })));
    await set(el, "Email", "ray@example.com");
    await set(el, "Password", "ray chose this one");
    await set(el, "Authenticator code", "123456");
    await submit(el);
    expect(replaced.mock.calls.map((c) => c[2])).toEqual(["#/"]);
  });

  it("says the Board is the owner's and offers Sign out, not a connectivity splash", async () => {
    const refused = reply({ code: "not_owner", why: "only the owner uses the board" }, 403);
    const { el, sent } = await mountApp("#/", (path, method) => {
      if (path === "/api/session") return reply({ user: "u2", name: "Sam", role: "member", ready: true, login: "password", build: "" });
      if (path === "/api/sign-out" && method === "POST") return reply({ ok: true });
      if (path.startsWith("/api/") && !path.startsWith("/api/sign-out")) return refused;
      return undefined;
    });
    expect(el.textContent).toContain("This Board is for the owner. You're signed in as Sam.");
    expect(el.textContent).not.toContain("Can't reach the board");
    const buttons = [...el.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Sign out"]);
    await act(async () => buttons[0]!.click());
    expect(sent.some((x) => x.path === "/api/sign-out" && x.method === "POST")).toBe(true);
  });
});

describe("a session that ends", () => {
  it("shows Sign in once, and nothing asks the kernel again: not an event, not a reset", async () => {
    const events = fakeEvents();
    let ended = false;
    const { el, sent } = await mountApp("#/", (path) =>
      path === "/api/sign-in" ? reply({ login: "password", issuer: null }) : ended ? reply({ code: "signed_out", why: "sign in" }, 401) : undefined);
    expect(el.querySelector(".topnav")).not.toBeNull();
    ended = true;
    await events.emit("reset");
    await settle();
    expect(el.querySelector("form")?.textContent).toContain("Password");
    const asked = sent.length;
    for (const name of ["home", "approvals", "tasks", "fleet", "settings", "connections", "reset"]) await events.emit(name);
    await settle();
    expect(sent.slice(asked).filter((s) => s.path !== "/api/sign-in")).toEqual([]);
    expect(el.querySelector("form")?.textContent).toContain("Password");
  });

  it("a device last used by another account shows this account's board once the session is read (the cache is cleared under it)", async () => {
    localStorage.setItem("aidenhq.cache.account", "u0");
    const { el } = await mountApp("#/");
    expect(el.querySelector(".app.boot")).toBeNull();
    expect(el.querySelector(".topnav")).not.toBeNull();
    expect(localStorage.getItem("aidenhq.cache.account")).toBe("u1");
  });
});

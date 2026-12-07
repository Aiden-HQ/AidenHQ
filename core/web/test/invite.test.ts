// The invitation page (#/invite/<code>, no session): name and password create the account, then the sign-in page's authenticator
// step follows with the address and password just chosen; the kernel's refusals are said as they are.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Invite, inviteEmail } from "../src/Invite";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});
const code = (claim: unknown) => `ahqi_${Buffer.from(JSON.stringify(claim)).toString("base64url")}.mac`;
const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 25))));
const set = async (el: HTMLElement, label: string, v: string) => {
  const input = [...el.querySelectorAll<HTMLElement>("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
async function open(c: string, answers: Record<string, [number, unknown]>) {
  const sent: { path: string; body: any }[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const [status, body] = answers[path] ?? (path === "/api/sign-in" ? [200, { login: "password", issuer: null }] : [404, { code: "nope", why: path }]);
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(Invite, { code: c })));
  await wait();
  return { el, sent };
}
const submit = async (el: HTMLElement) => { await act(async () => void el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); await wait(); };

describe("invitation page", () => {
  it("reads the address from the code, creates the account, then enrols an authenticator", async () => {
    const c = code({ workspace: "w", email: "kim@example.com", until: 1 });
    expect(inviteEmail(c)).toBe("kim@example.com");
    const { el, sent } = await open(c, { "/api/invites/accept": [200, { id: "u3" }], "/api/sign-in/enroll": [200, { uri: "otpauth://totp/x?secret=ABC" }] });
    expect(el.textContent).toContain("kim@example.com");
    await set(el, "Your name", "Kim");
    await set(el, "Password", "a long enough password");
    await submit(el);
    expect(sent.find((s) => s.path === "/api/invites/accept")!.body).toEqual({ code: c, name: "Kim", password: "a long enough password" });
    expect(sent.find((s) => s.path === "/api/sign-in/enroll")!.body).toEqual({ email: "kim@example.com", password: "a long enough password" });
    expect(el.textContent).toContain("Set up your authenticator");
  });

  it("asks for the address when the code doesn't name it", async () => {
    const { el, sent } = await open("ahqi_zzz.mac", { "/api/invites/accept": [200, { id: "u3" }], "/api/sign-in/enroll": [200, { uri: "otpauth://totp/x?secret=ABC" }] });
    await set(el, "Email", "sam@example.com");
    await set(el, "Your name", "Sam");
    await set(el, "Password", "a long enough password");
    await submit(el);
    expect(sent.find((s) => s.path === "/api/sign-in/enroll")!.body.email).toBe("sam@example.com");
  });

  it.each([
    [422, "invalid_invite", "this invitation is wrong or has expired"],
    [422, "email_taken", "that email already has an account"],
    [400, "weak_password", "the password must be 8 to 128 characters"],
  ])("says %s %s plainly and stays on the page", async (status, why, words) => {
    const { el } = await open(code({ email: "kim@example.com" }), { "/api/invites/accept": [status, { code: why, why: words }] });
    await set(el, "Your name", "Kim");
    await set(el, "Password", "short");
    await submit(el);
    expect(el.textContent).toContain(words);
    expect(el.textContent).toContain("You're invited");
  });
});

describe("password reset page", () => {
  it("sets a new password from the link, says a used link plainly, and points to sign-in", async () => {
    const c = code({ workspace: "w", email: "kim@example.com", until: 1 });
    const sent: { path: string; body: any }[] = [];
    let first = true;
    stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const [status, body] = first ? ((first = false), [422, { code: "invalid_invite", why: "this link is wrong, used or has expired: ask for a new one" }]) : [200, { ok: true }];
      return { ok: status < 400, status, text: async () => JSON.stringify(body) };
    }));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const { PasswordReset } = await import("../src/PasswordReset");
    await act(async () => root!.render(createElement(PasswordReset, { code: c })));
    expect(el.textContent).toContain("kim@example.com");
    await set(el, "New password", "a long enough password");
    await submit(el);
    expect(sent[0]!.path).toBe("/api/password/reset");
    expect(sent[0]!.body).toEqual({ code: c, password: "a long enough password" });
    expect(el.querySelector("[role=alert]")?.textContent).toContain("ask for a new one");
    await submit(el);
    expect(el.textContent).toContain("Password changed");
    expect(el.querySelector("a[href='#/sign-in']")).not.toBeNull();
  });
});

// The first-run page (web/src/FirstRun.tsx): account, authenticator, model key, then hello; a reload resumes at the first unfinished
// step; a used link says so; a wrong code goes back to the code and keeps the link.
import { afterEach, beforeEach, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FirstRun } from "../src/FirstRun";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = "t".repeat(43);
let root: Root | undefined;
let el: HTMLElement;
beforeEach(() => {
  el = document.createElement("div");
  document.body.append(el);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  el.remove();
  unstubAllGlobals();
});

type Call = { path: string; body: unknown };
function server(o: { state?: { status: number; body: unknown }; finish?: { status: number; body: unknown } } = {}) {
  const calls: Call[] = [];
  stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
    const path = String(url);
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    const r = path.startsWith("/v1/firstrun/state") ? (o.state ?? { status: 200, body: { step: "account", email: null } })
      : path === "/v1/firstrun/account" ? { status: 200, body: { ok: true, enrolled: false } }
      : path === "/v1/firstrun/totp" ? { status: 200, body: { enrolled: false, uri: "otpauth://totp/AidenHQ:me?secret=JBSWY3DPEHPK3PXP&issuer=AidenHQ" } }
      : (o.finish ?? { status: 200, body: { ok: true } });
    return new Response(JSON.stringify(r.body), { status: r.status });
  });
  return calls;
}
const mount = async () => {
  root = createRoot(el);
  await act(async () => root!.render(<FirstRun token={TOKEN} />));
  await act(async () => new Promise((r) => setTimeout(r, 5)));
};
const type = async (label: string, value: string) => {
  const input = [...el.querySelectorAll("label")].find((l) => l.textContent === label)?.control as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = async () => {
  await act(async () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await act(async () => new Promise((r) => setTimeout(r, 5)));
};

it("starts the Name field with the name given at install, which can still be changed", async () => {
  const calls = server({ state: { status: 200, body: { step: "account", email: "me@example.com", name: "Alex Doe" } } });
  await mount();
  const field = () => ([...el.querySelectorAll("label")].find((l) => l.textContent === "Your name")?.control as HTMLInputElement).value;
  expect(field()).toBe("Alex Doe");
  await type("Your name", "Alex D.");
  await type("Password", "correct horse battery");
  await submit();
  expect(calls.find((c) => c.path === "/v1/firstrun/account")?.body).toMatchObject({ email: "me@example.com", name: "Alex D." });
});

it("walks the account, the authenticator and the model key, with one primary button each", async () => {
  const calls = server();
  await mount();
  expect(el.textContent).toContain("Step 1 of 4 · Your account");
  expect(el.querySelectorAll(".btn.primary")).toHaveLength(1);
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  expect(el.textContent).toContain("Step 2 of 4 · Your authenticator");
  expect(el.querySelector(".firstrun-qr svg")).toBeTruthy();
  expect(calls.find((c) => c.path === "/v1/firstrun/account")?.body).toMatchObject({ email: "me@example.com", name: "Me" });
  await type("6-digit code", "123456");
  await submit();
  expect(el.textContent).toContain("Step 3 of 4 · A model key");
  await type("OpenRouter key", "fake-openrouter-key");
  expect(el.querySelector(".btn.primary")?.textContent).toBe("Say hello to Aiden");
  expect(el.textContent).not.toContain("sk-or-test-key");
  let landed = "";
  const original = location.assign.bind(location);
  Object.defineProperty(location, "assign", { configurable: true, value: (u: string) => void (landed = u) });
  try {
    await submit();
  } finally {
    Object.defineProperty(location, "assign", { configurable: true, value: original });
  }
  expect(calls.at(-1)).toMatchObject({ path: "/v1/firstrun/finish", body: { password: "correct horse battery", totp_code: "123456", openrouter_key: "fake-openrouter-key" } });
  expect(landed).toBe("/#/");
});

it("offers the setup key when the code cannot be scanned: shown on request, with a copy button", async () => {
  server();
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
  await mount();
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  expect(el.textContent).not.toContain("JBSW");
  const show = [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Can't scan"))!;
  await act(async () => show.click());
  expect([...el.querySelectorAll("code span")].map((s) => s.textContent)).toEqual(["JBSW", "Y3DP", "EHPK", "3PXP"]);
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Copy setup key")!.click());
  expect(copied).toEqual(["JBSWY3DPEHPK3PXP"]);
  expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Copied")).toBe(true);
  expect(el.querySelectorAll(".btn.primary")).toHaveLength(1);
});

it("resumes at the model key after a reload that follows the authenticator, asking for the password and a code there", async () => {
  sessionStorage.clear();
  server();
  await mount();
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  await type("6-digit code", "123456");
  await submit();
  expect(el.textContent).toContain("Step 3 of 4 · A model key");
  // The tab reloads: the server still says the authenticator is unfinished, the tab remembers it got past it.
  await act(async () => root?.unmount());
  server({ state: { status: 200, body: { step: "totp", email: "me@example.com" } } });
  await mount();
  expect(el.textContent).toContain("Step 3 of 4 · A model key");
  expect([...el.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["OpenRouter key", "Password", "6-digit code"]);
  sessionStorage.clear();
});

it("goes back from the model key to the authenticator, and never depends on browser storage", async () => {
  sessionStorage.clear();
  server();
  await mount();
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  await type("6-digit code", "123456");
  await submit();
  expect(el.textContent).toContain("Step 3 of 4 · A model key");
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Back to the authenticator")!.click());
  expect(el.textContent).toContain("Step 2 of 4 · Your authenticator");
  // Back at the authenticator it is the server's step again after a reload.
  await act(async () => root?.unmount());
  server({ state: { status: 200, body: { step: "totp", email: "me@example.com" } } });
  await mount();
  expect(el.textContent).toContain("Step 2 of 4 · Your authenticator");
  // Storage blocked by the browser: the page still opens at the server's step.
  await act(async () => root?.unmount());
  const blocked = Object.getOwnPropertyDescriptor(window, "sessionStorage");
  Object.defineProperty(window, "sessionStorage", { configurable: true, get: () => { throw new DOMException("blocked", "SecurityError"); } });
  try {
    server({ state: { status: 200, body: { step: "totp", email: "me@example.com" } } });
    await mount();
    expect(el.textContent).toContain("Step 2 of 4 · Your authenticator");
  } finally {
    if (blocked) Object.defineProperty(window, "sessionStorage", blocked);
  }
});

it("shows a bound email fixed, and resumes at the authenticator after a reload (asking for the password again)", async () => {
  server({ state: { status: 200, body: { step: "totp", email: "me@example.com" } } });
  await mount();
  expect(el.textContent).toContain("Step 2 of 4 · Your authenticator");
  expect(el.querySelector(".firstrun-qr")).toBeNull();
  expect([...el.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["Password"]);
});

it("says a used link is no longer valid and offers no form", async () => {
  server({ state: { status: 410, body: { code: "setup_link_used" } } });
  await mount();
  expect(el.textContent).toContain("no longer valid");
  expect(el.querySelector("form")).toBeNull();
});

it("a wrong code keeps the finish step with an empty code field and the reason, keeping the link", async () => {
  server({ finish: { status: 401, body: { code: "invalid_credentials", why: "no" } } });
  await mount();
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  await type("6-digit code", "000000");
  await submit();
  await type("OpenRouter key", "fake-openrouter-key");
  await submit();
  expect(el.textContent).toContain("Step 3 of 4");
  expect(el.textContent).toContain("That code or password was not right");
  // The code field is back for the next code (a resumed setup types its first digit without the field vanishing).
  expect(el.textContent).toContain("6-digit code");
  expect(el.textContent).not.toContain("no longer valid");
});

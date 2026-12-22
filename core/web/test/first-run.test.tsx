// The first-run page (web/src/FirstRun.tsx): account, authenticator, then Aiden's chat; a reload resumes at the first unfinished
// step; a used link says so; a wrong code goes back to the code and keeps the link.
import { expect, it } from "bun:test";
import { act } from "react";
import { FirstRun } from "../src/FirstRun";
import { stubGlobal } from "./stubs";
import { mountNode, settle, typeInto, unmount } from "./render";

const TOKEN = "t".repeat(43);
let el: HTMLElement;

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
  el = await mountNode(<FirstRun token={TOKEN} />);
  await settle(1, 5);
};
const type = async (label: string, value: string) => {
  const input = [...el.querySelectorAll("label")].find((l) => l.textContent === label)?.control as HTMLInputElement;
  await typeInto(input, value);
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

const finishing = async () => {
  let landed = "";
  const original = location.assign.bind(location);
  Object.defineProperty(location, "assign", { configurable: true, value: (u: string) => void (landed = u) });
  try {
    await submit();
  } finally {
    Object.defineProperty(location, "assign", { configurable: true, value: original });
  }
  return landed;
};

it("walks the account and the authenticator with one primary button each, asks for no model, and lands on Aiden's chat", async () => {
  const calls = server();
  await mount();
  expect(el.textContent).toContain("Step 1 of 3 · Your account");
  expect(el.querySelectorAll(".btn.primary")).toHaveLength(1);
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  expect(el.textContent).toContain("Step 2 of 3 · Your authenticator");
  expect(el.querySelector("svg.firstrun-qr[role=img]")).toBeTruthy();
  expect(calls.find((c) => c.path === "/v1/firstrun/account")?.body).toMatchObject({ email: "me@example.com", name: "Me" });
  expect(el.querySelector(".btn.primary")?.textContent).toBe("Say hello to Aiden");
  await type("6-digit code", "123456");
  expect(await finishing()).toBe("/#/agents/t/chief-of-staff");
  expect(calls.at(-1)).toEqual({ path: "/v1/firstrun/finish", body: { token: TOKEN, password: "correct horse battery", totp_code: "123456" } });
});

it("finishes after a reload that follows a confirmed authenticator with the password and a code", async () => {
  const calls = server({ state: { status: 200, body: { step: "finish", email: "me@example.com" } } });
  await mount();
  expect([...el.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["Password", "6-digit code"]);
  await type("Password", "correct horse battery");
  await type("6-digit code", "123456");
  expect(await finishing()).toBe("/#/agents/t/chief-of-staff");
  expect(calls.at(-1)?.path).toBe("/v1/firstrun/finish");
});

it("shows a bound email fixed, and resumes at the authenticator after a reload (asking for the password again)", async () => {
  server({ state: { status: 200, body: { step: "totp", email: "me@example.com" } } });
  await mount();
  expect(el.textContent).toContain("Step 2 of 3 · Your authenticator");
  expect(el.querySelector(".firstrun-qr")).toBeNull();
  expect([...el.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["Password"]);
});

it("a wrong code stays on the authenticator with an empty code field and the reason, keeping the link", async () => {
  server({ finish: { status: 401, body: { code: "invalid_credentials", why: "no" } } });
  await mount();
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  await type("6-digit code", "000000");
  await submit();
  expect(el.textContent).toContain("Step 2 of 3");
  expect(el.textContent).toContain("That code or password was not right");
  expect(el.querySelector(".firstrun-qr")).toBeTruthy();
  expect([...el.querySelectorAll("label")].find((l) => l.textContent === "6-digit code")?.control).toHaveProperty("value", "");
  expect(el.textContent).not.toContain("no longer valid");
});

it("offers a retry when the status read fails, and a valid link then resumes", async () => {
  let down = true;
  stubGlobal("fetch", async (url: string) => {
    if (String(url).startsWith("/v1/firstrun/state")) return down ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ step: "account", email: null }), { status: 200 });
    return new Response("{}", { status: 404 });
  });
  await mount();
  expect(el.textContent).toContain("Couldn't check this setup link");
  expect(el.textContent).not.toContain("no longer valid");
  down = false;
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
  await settle(1, 5);
  expect(el.textContent).toContain("Step 1 of 3 · Your account");
});

it("says a used or expired link is no longer valid, with no retry and the command for a new one", async () => {
  server({ state: { status: 410, body: { code: "setup_link_used", why: "used" } } });
  await mount();
  expect(el.textContent).toContain("no longer valid");
  expect(el.querySelector("code")?.textContent).toBe("curl -fsSL https://get.aidenhq.ai | sh -s -- --link");
  expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Try again")).toBe(false);
});

it("says a dropped setup request failed, keeping what was typed", async () => {
  server();
  const answered = globalThis.fetch;
  stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
    if (String(url) === "/v1/firstrun/account") throw new TypeError("network down");
    return answered(url as never, init as never);
  });
  await mount();
  await type("Email", "me@example.com");
  await type("Your name", "Me");
  await type("Password", "correct horse battery");
  await submit();
  expect(el.textContent).toContain("Couldn't reach the server");
  expect([...el.querySelectorAll("label")].find((l) => l.textContent === "Password")?.control).toHaveProperty("value", "correct horse battery");
});

it("waits while the server is still starting, then carries on by itself", async () => {
  const o = { state: { status: 503, body: { code: "setup_starting", why: "AidenHQ is still starting" } } as { status: number; body: unknown } };
  server(o);
  const every: (() => void)[] = [];
  const original = globalThis.setInterval;
  stubGlobal("setInterval", (f: () => void, ms: number) => (ms === 3_000 ? (every.push(f), 0) : original(f, ms)));
  await mount();
  expect(el.textContent).toContain("AidenHQ is still starting. This page continues by itself.");
  expect(el.textContent).not.toContain("no longer valid");
  o.state = { status: 200, body: { step: "account", email: null } };
  await act(async () => every.at(-1)!());
  await settle(1, 5);
  expect(el.textContent).toContain("Step 1 of 3 · Your account");
});

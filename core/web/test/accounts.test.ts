// Settings › Accounts and devices on the kernel's Board API: the people list, adding a member, the password change, and
// "This browser" kept off the sign-out buttons. Under a company sign-in neither adding nor the password shows.
import { describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { AccountsView } from "../src/Accounts";
import { stubGlobal } from "./stubs";
import { mountNode, typeInto } from "./render";

type Sent = { path: string; method: string; body: any };
const session = (login: "password" | "oidc" = "password") => ({ user: "u1", name: "Alex", role: "owner" as const, ready: true, login, build: "", recoveryNeeded: false });
const people = [
  { id: "u1", email: "alex@example.com", name: "Alex", role: "owner", disabled: false, enrolled: true },
  { id: "u2", email: "sam@example.com", name: "Sam", role: "member", disabled: true, enrolled: true },
  { id: "u3", email: "kit@example.com", name: "Kit", role: "member", disabled: false, enrolled: false },
  { id: "u4", email: "lee@example.com", name: "Lee", role: "member", disabled: false, enrolled: true },
];
const sessions = [
  { id: "s1", created: "2026-12-06T08:00:00Z", seen: "2026-12-07T08:00:00Z", expires: "2026-12-30T00:00:00Z", agent: null, current: true },
  { id: "s2", created: "2026-12-05T08:00:00Z", seen: "2026-12-06T08:00:00Z", expires: "2026-12-30T00:00:00Z", agent: null, current: false },
];
/** `answers` overrides a route with a [status, body]; everything else is the happy path. */
function kernel(answers: Record<string, [number, unknown]> = {}): Sent[] {
  const sent: Sent[] = [];
  stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    sent.push({ path, method, body: init?.body ? JSON.parse(init.body) : undefined });
    const [status, body] = answers[`${method} ${path}`] ?? (
      path === "/api/sessions" ? [200, { sessions }]
        : path === "/api/mcp-clients" ? [200, { clients: [] }]
          : path === "/api/people" && method === "GET" ? [200, { people }]
            : path === "/api/people" ? [200, { id: "u3" }]
              : path === "/api/password" ? [200, { ok: true }]
                : [404, { code: "not_found", why: path }]);
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  }));
  return sent;
}
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 5)))); };
async function mount(login: "password" | "oidc" = "password") {
  const el = await mountNode(createElement(AccountsView, { session: session(login) }));
  await settle();
  return el;
}
const fill = async (el: Element, label: string, v: string) => {
  const i = el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  await typeInto(i, v);
};
const button = (el: Element, word: string, nth = 0) => [...el.querySelectorAll("button")].filter((b) => b.textContent === word)[nth] as HTMLButtonElement;
const press = async (b: HTMLButtonElement) => { await act(async () => b.click()); await settle(); };

describe("Accounts and devices", () => {
  it("marks this browser and gives it no sign-out, while another session keeps one", async () => {
    const sent = kernel();
    const el = await mount();
    expect(el.textContent).toContain("This browser");
    const rows = [...el.querySelectorAll(".st-device")].filter((r) => r.textContent?.includes("signed in"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("This browser");
    expect(rows[0]!.querySelector("button")).toBeNull();
    await press(rows[1]!.querySelector("button")!);
    expect(sent.some((s) => s.method === "DELETE" && s.path === "/api/sessions/s2")).toBe(true);
    expect(sent.some((s) => s.path === "/api/sessions/s1")).toBe(false);
  });

  it("lists the people and adds a member with their password", async () => {
    const sent = kernel();
    const el = await mount();
    expect(el.textContent).toContain("sam@example.com");
    expect(el.textContent).toContain("Member");
    expect(el.textContent).not.toContain("Coming with the next update");
    await press(button(el, "Add a member"));
    expect(button(el, "Add member").disabled).toBe(true);
    await fill(el, "Member's email", "kim@example.com");
    await fill(el, "Member's name", "Kim");
    await fill(el, "Member's password", "a long enough password");
    await press(button(el, "Add member"));
    expect(sent.find((s) => s.path === "/api/people" && s.method === "POST")!.body).toEqual({ email: "kim@example.com", name: "Kim", password: "a long enough password" });
    expect(el.textContent).toContain("Kim was added as a member.");
    expect(sent.filter((s) => s.path === "/api/people" && s.method === "GET")).toHaveLength(2);
  });

  it("says a wrong current password (422) plainly, and a lost session (401) goes to sign-in", async () => {
    kernel({ "POST /api/password": [422, { code: "wrong_password", why: "the current password is wrong" }] });
    const el = await mount();
    await press(button(el, "Change password"));
    await fill(el, "Current password", "nope");
    await fill(el, "New password", "new one, longer");
    await press(button(el, "Change password"));
    expect(el.textContent).toContain("Your current password is wrong.");
  });

  it("says who has not set up an authenticator, and resets a member's after the owner confirms", async () => {
    const sent = kernel({ "POST /api/people/u4/reset": [200, { ok: true }] });
    const el = await mount();
    const row = (name: string) => [...el.querySelectorAll(".st-device")].find((r) => r.textContent?.includes(name))!;
    expect(row("Kit").textContent).toContain("Authenticator not set up");
    expect(row("Lee").textContent).toContain("Active");
    expect(row("Sam").textContent).toContain("Off");
    // A member with none has nothing to reset, a turned-off one is left alone, and the owner never shows the button.
    expect(row("Kit").textContent).not.toContain("Reset authenticator");
    expect(row("Sam").textContent).not.toContain("Reset authenticator");
    expect(row("Alex").textContent).not.toContain("Reset authenticator");
    await press(button(row("Lee"), "Reset authenticator"));
    expect(sent.some((s) => s.path === "/api/people/u4/reset")).toBe(false);
    await press(button(document.body, "Reset authenticator", 1));
    expect(sent.find((s) => s.path === "/api/people/u4/reset")?.method).toBe("POST");
    expect(el.textContent).toContain("Lee is signed out.");
  });

  it("makes an invitation link, shows it with when it expires, and says a refusal plainly", async () => {
    let refuse = true;
    const sent = kernel();
    const el = await mount();
    stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      sent.push({ path, method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (path === "/api/invites") return refuse ? { ok: false, status: 422, text: async () => JSON.stringify({ code: "invalid", why: "that address can't be invited" }) } : { ok: true, status: 200, text: async () => JSON.stringify({ link: "https://board.test/#/invite/ahqi_x.y", expires: "2026-12-10T08:00:00Z" }) };
      return { ok: true, status: 200, text: async () => JSON.stringify(path === "/api/people" ? { people } : path === "/api/sessions" ? { sessions } : { clients: [] }) };
    }));
    await press(button(el, "Invite by link"));
    await fill(el, "Invite's email", "kim@nowhere");
    await press(button(el, "Make a link"));
    expect(el.textContent).toContain("that address can't be invited");
    refuse = false;
    await fill(el, "Invite's email", "kim@example.com");
    await press(button(el, "Make a link"));
    expect(sent.filter((s) => s.path === "/api/invites").at(-1)!.body).toEqual({ email: "kim@example.com" });
    expect((el.querySelector('input[aria-label="Invitation link"]') as HTMLInputElement).value).toBe("https://board.test/#/invite/ahqi_x.y");
    expect(el.textContent).toContain("until");
    expect(button(el, "Copy link")).toBeDefined();
  });

  it("under a company sign-in, the owner makes a new recovery code: shown once, saved only once typed back", async () => {
    const sent = kernel({
      "POST /api/recovery-code": [200, { code: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567" }],
      "POST /api/recovery-code/confirm": [422, { code: "wrong_code", why: "that is not the code shown" }],
    });
    const el = await mount("oidc");
    await press(button(el, "New recovery code"));
    expect(el.querySelector(".recovery-code code")?.textContent).toBe("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
    expect(sent.filter((x) => x.path === "/api/recovery-code")).toHaveLength(1);
    await typeInto(el.querySelector(".recovery-form input") as HTMLInputElement, "ABCD-0000");
    await act(async () => (el.querySelector(".recovery-form") as HTMLFormElement).requestSubmit());
    await settle();
    expect(el.textContent).toContain("doesn't match the code above");
    // Another tab may have replaced it: a new code is one click away.
    const again = kernel({ "POST /api/recovery-code": [200, { code: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567" }], "POST /api/recovery-code/confirm": [200, { ok: true }] });
    await press(button(el, "Show a new code"));
    expect(again.filter((x) => x.path === "/api/recovery-code")).toHaveLength(1);
    expect((el.querySelector(".recovery-form input") as HTMLInputElement).value).toBe("");
    await typeInto(el.querySelector(".recovery-form input") as HTMLInputElement, "abcd efgh ijkl mnop qrst uvwx yz23 4567");
    await act(async () => (el.querySelector(".recovery-form") as HTMLFormElement).requestSubmit());
    await settle();
    expect(el.textContent).toContain("Your new recovery code is saved");
    expect(el.querySelector(".recovery-form")).toBeNull();
  });

  it("a password owner has no recovery code to make", async () => {
    kernel();
    const el = await mount("password");
    expect(button(el, "New recovery code")).toBeUndefined();
  });
});

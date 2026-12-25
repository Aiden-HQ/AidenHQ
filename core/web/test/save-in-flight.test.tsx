// A form that saves holds its fields while the save is out, so a later edit is never closed over by the earlier save's success
// (web/src/SecretMaps.tsx, TailnetKey.tsx, PasswordReset.tsx and Scheduled.tsx).
import { expect, it } from "bun:test";
import { act, createElement } from "react";
import { PasswordReset } from "../src/PasswordReset";
import { SecretMaps } from "../src/SecretMaps";
import { TailnetKey } from "../src/TailnetKey";
import { answer, mountNode, settle, stubApi, typeInto } from "./render";

/** A response the test resolves when it wants the request to finish. */
const held = () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return { gate, release: () => act(async () => (release(), await settle(2, 5))) };
};
const press = (el: Element, label: string) => act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click());

it("holds the tailnet key field while the key is saving", async () => {
  const h = held();
  stubApi((path, method) => {
    if (path === "/api/access/tailnet-key" && method === "GET") return answer({ set: false });
    if (path === "/api/access/tailnet-key" && method === "POST") return h.gate.then(() => answer({ ok: true }));
    return undefined;
  });
  const el = await mountNode(createElement(TailnetKey));
  await settle(2, 5);
  const box = () => el.querySelector<HTMLInputElement>("input[aria-label='Tailscale auth key']")!;
  await typeInto(box(), "tskey-auth-1");
  await press(el, "Save key");
  expect(box().disabled).toBe(true);
  await h.release();
  expect(box().disabled).toBe(false);
});

it("holds the new-password field while the reset is saving", async () => {
  const h = held();
  stubApi((path) => (path === "/api/password/reset" ? h.gate.then(() => answer({ ok: true })) : undefined));
  const el = await mountNode(createElement(PasswordReset, { code: "c".repeat(30) }));
  const box = () => el.querySelector<HTMLInputElement>("input[type=password]")!;
  await typeInto(box(), "correct horse battery");
  await act(async () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(box().disabled).toBe(true);
  await h.release();
  expect(el.textContent).toContain("Password changed");
});

it("holds a sign-in form's fields while its entry is saving", async () => {
  const h = held();
  stubApi((path, method) => {
    if (path === "/api/pages/mod/secret-maps" && method === "GET") return answer({ maps: [{ secret: "app_logins", fields: [{ name: "password", label: "Password", kind: "password" }], keys: [{ key: "alpha", set: false, listed: true }] }] });
    if (path === "/api/pages/mod/secret-maps" && method === "POST") return h.gate.then(() => answer({ ok: true }));
    return undefined;
  });
  const el = await mountNode(createElement(SecretMaps, { page: "mod", reload: 0 }));
  await settle(2, 5);
  await press(el, "Set");
  const box = () => el.querySelector<HTMLInputElement>("input[name=password]")!;
  await typeInto(box(), "s3cret");
  await act(async () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(box().disabled).toBe(true);
  await h.release();
});

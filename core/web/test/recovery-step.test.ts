// An owner who signs in through the company's identity provider and has no recovery code saves one before the board shows: a
// backup of the install opens with it (docs/design/master-key.md). Under StrictMode one code is asked for, not two.
import { expect, it } from "bun:test";
import { act } from "react";
import { answer, mountApp, settle } from "./app-fixture";
import { typeInto } from "./render";

it("the board waits behind the recovery code until the owner types it back", async () => {
  let saved = false;
  const { el, sent } = await mountApp("#/", (path, method) => {
    if (path === "/api/session") return answer({ user: "u1", name: "Alex", role: "owner", ready: true, login: "oidc", build: "", recoveryNeeded: !saved });
    if (path === "/api/recovery-code" && method === "POST") return answer({ code: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567" });
    if (path === "/api/recovery-code/confirm") return (saved = true), answer({ ok: true });
    return undefined;
  }, { strict: true });
  expect(el.textContent).toContain("Save your recovery code");
  expect(el.querySelector(".recovery-code code")?.textContent).toBe("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
  expect(sent.filter((s) => s.path === "/api/recovery-code")).toHaveLength(1);
  await typeInto(el.querySelector(".recovery-form input") as HTMLInputElement, "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
  await act(async () => (el.querySelector(".recovery-form") as HTMLFormElement).requestSubmit());
  await settle();
  expect(sent.find((s) => s.path === "/api/recovery-code/confirm")?.body).toEqual({ code: "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567" });
  expect(el.textContent).not.toContain("Save your recovery code");
});

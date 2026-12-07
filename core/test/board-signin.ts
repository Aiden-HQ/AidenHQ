import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import type { world } from "./fixture.ts";

export const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
type Signable = Pick<Awaited<ReturnType<typeof world>>, "db" | "ownerId" | "ws" | "core">;

/** Signs the fixture's owner in for real on a mounted Board and returns the session cookie. */
export async function signIn(h: Signable, url: string): Promise<string> {
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  if (typeof (await h.core.identity.signUp(h.ws, owner)) !== "string") throw new Error("sign-up failed");
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  return signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
}

/** The owner's session as two calls (a POST carries the same-origin header the Board's CSRF check wants). */
export const client = (url: string, cookie: string) => ({
  get: (path: string) => fetch(`${url}${path}`, { headers: { cookie } }),
  post: (path: string, body: unknown = {}) => fetch(`${url}${path}`, { method: "POST", headers: { cookie, origin: url, "content-type": "application/json" }, body: JSON.stringify(body) }),
});

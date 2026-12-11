import { SESSION_S } from "../identity/index.ts";

// Cookie-header pairs from Better Auth as the browser keeps them. A `__Host-` one carries `Secure` itself (a browser drops it
// without); the gate adds `Secure` to any other over https.
const attrs = (name: string, maxAge: number) => `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${name.startsWith("__Host-") ? "; Secure" : ""}`;
export const setCookies = (pairs: string, maxAge = SESSION_S) => pairs.split("; ").filter((p) => p.includes("=")).map((p) => `${p}; ${attrs(p, maxAge)}`);
export const cleared = (cookie: string) =>
  cookie.split(";").map((c) => c.trim().split("=")[0] ?? "").filter((n) => /^(__Host-)?better-auth\./.test(n)).map((n) => `${n}=; ${attrs(n, 0)}`);

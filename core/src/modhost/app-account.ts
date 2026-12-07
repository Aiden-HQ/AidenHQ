import type { Connection } from "@aidenhq/core-sdk";

// A connection's account `app` (its manifest's `app:` block): the install's code-host App, minted per target by the
// kernel. A write is bound to it when it is filed; a read goes as it where the App covers the read's target.

export const APP_ACCOUNT = "app";
type Level = "read" | "write";
/** The kernel's App: a token for one target and these permissions, undefined where it doesn't cover them, a throw when it is set up but unusable. */
export type AppMint = { token(target: string, permissions: Record<string, Level>): Promise<string | undefined>; forget(target: string): void };
export type AppNeed = { target: string; permissions: Record<string, Level> };

const TARGET = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const whole = (source: string) => new RegExp(`^(?:${source})$`);

/** The target and permission one request needs from the App, or undefined when it names none (it goes as the owner). */
export function appNeed(c: Connection, method: string, url: URL): AppNeed | undefined {
  if (!c.app || c.transport.kind !== "http") return undefined;
  const base = new URL(c.transport.base);
  const prefix = base.pathname.replace(/\/+$/, "");
  if (url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/`)) return undefined;
  const path = url.pathname.slice(prefix.length);
  const target = whole(c.app.target).exec(path)?.[1];
  const route = c.app.routes.find((r) => whole(r.path).test(path));
  if (!target || !route || !TARGET.test(target)) return undefined;
  return { target, permissions: { [route.permission]: method === "GET" || method === "HEAD" ? "read" : "write" } };
}

/** What a whole plan needs: every request on one target with a route, their permissions merged (write wins); else undefined. */
export function planNeed(c: Connection, requests: readonly unknown[]): AppNeed | undefined {
  let need: AppNeed | undefined;
  for (const q of requests) {
    if (typeof q !== "object" || q === null || !("method" in q) || !("path" in q) || typeof q.method !== "string" || typeof q.path !== "string" || !URL.canParse(q.path)) return undefined;
    const one = appNeed(c, q.method, new URL(q.path));
    if (!one || (need && need.target.toLowerCase() !== one.target.toLowerCase())) return undefined;
    const permissions: Record<string, Level> = { ...need?.permissions };
    for (const [p, l] of Object.entries(one.permissions)) if (permissions[p] !== "write") permissions[p] = l;
    need = { target: one.target, permissions };
  }
  return need;
}

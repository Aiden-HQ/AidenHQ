import type { Connection } from "@aidenhq/core-sdk";

// A connection's account `app` (its manifest's `app:` block): the install's code-host App, minted per target by the
// kernel. A write is bound to it when it is filed; a read goes as it where the App covers the read's target.

// A write filed as the App names which App (`app:<id>`): a replaced App never sends what another was approved for. A saved
// account's name can't hold a colon, so no sign-in is ever read as the App.
const APP_PREFIX = "app:";
export const appAccount = (app: string) => `${APP_PREFIX}${app}`;
export const appOf = (account: string | null | undefined): string | undefined => (account?.startsWith(APP_PREFIX) ? account.slice(APP_PREFIX.length) : undefined);
type Level = "read" | "write";
/** The App's own identity: its id and the bot login its events carry (`<slug>[bot]`). */
type AppIdentity = { id: string; login: string };
/** The kernel's App: a token for one target and these permissions with the App's id, undefined where it doesn't cover them, a throw when it is set up but unusable. */
// `fresh`: a cached "not covered" is read again (a write about to be filed as the owner).
export type AppMint = {
  /** The code host's API origin: the only place this App's token is ever sent, whatever a connection's own `base` says. */
  api: string;
  token(target: string, permissions: Record<string, Level>, o?: { fresh?: boolean }): Promise<{ token: string; app: string } | undefined>;
  forget(target: string): void;
  /** A write GitHub refused for a permission the App's installation claims but the token lacked: remembered per target, operation and permissions, so the next same operation is refused when filed (`lacks`) instead of sent again. */
  refused?(target: string, permissions: Record<string, Level>, operation?: string): void;
  lacks?(target: string, permissions: Record<string, Level>, operation?: string): boolean;
  /** The App's id and bot login, read once and cached; undefined when it is not set up, a throw when the read fails. */
  identity?(): Promise<AppIdentity | undefined>;
};
/** Which of the install's Apps signs: its code host's own, or the second (the checker's). */
type GithubAppId = "install" | "checker";
export type AppMints = Partial<Record<GithubAppId, AppMint>>;
type AppNeed = { target: string; permissions: Record<string, Level>; identity: GithubAppId; operation?: string };

/** GitHub's refusal of a token that was short of a permission for the request. */
export const LACKED = /^403 [\s\S]*Resource not accessible by integration/;
/** What is known of a refused App write: which App's token was refused what, where. */
export const lacks = (n: AppNeed) => `GitHub refused the ${n.identity} App's token (it asked for ${Object.entries(n.permissions).map(([p, l]) => `${p} ${l}`).join(" and ")} on ${n.target}) as short of a permission; not asked again for a few minutes. If the installation lacks one of them, the owner must grant it in GitHub`;

const TARGET = /^(?!\.\.?\/)[A-Za-z0-9_.-]{1,100}\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
const whole = (source: string) => new RegExp(`^(?:${source})$`);

/**
 * The target and permissions one request needs from the App, or undefined when it names none (it goes as the owner). The
 * request must go to the connection's own base and to the App's own code-host API origin: a module whose `base` names
 * another host never receives the App's token.
 */
export function appNeed(c: Connection, method: string, url: URL, mints: AppMints | undefined): AppNeed | undefined {
  if (!c.app || c.transport.kind !== "http") return undefined;
  const api = mints?.[c.app.identity ?? "install"]?.api;
  const base = new URL(c.transport.base);
  const prefix = base.pathname.replace(/\/+$/, "");
  if (api === undefined || url.origin !== new URL(api).origin || url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/`)) return undefined;
  const path = url.pathname.slice(prefix.length);
  const target = whole(c.app.target).exec(path)?.[1];
  const route = c.app.routes.find((r) => (!r.methods || r.methods.some((m) => m === method)) && whole(r.path).test(path));
  if (!target || !route || !TARGET.test(target)) return undefined;
  const level: Level = method === "GET" || method === "HEAD" ? "read" : "write";
  return { target, permissions: Object.fromEntries([route.permission].flat().map((p) => [p, level])), identity: c.app.identity ?? "install" };
}

/** A request may need only some of its route's permissions (`permissions`): a merge's route names `contents` and `workflows`,
 *  and the plan asks for `workflows` only when the PR's diff changes one. Names the route does not declare narrow nothing. */
const narrowed = (route: Record<string, Level>, asked: unknown): Record<string, Level> => {
  if (!Array.isArray(asked) || !asked.length || !asked.every((p) => typeof p === "string")) return route;
  const kept = Object.fromEntries(Object.entries(route).filter(([p]) => asked.includes(p)));
  return Object.keys(kept).length ? kept : route;
};

/** An App write's identity for a cached refusal: its method and path, so a refusal on one operation never changes the
 *  actor of another that declares the same permissions (a pull request's assignee write and an issue create both ask
 *  `issues: write`, and only the first was refused). */
function operationOf(method: string, path: string): string {
  let p = path;
  if (/^https?:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      // A path that doesn't parse stays as written, so it matches only itself.
    }
  }
  return `${method} ${p}`;
}

/** What a whole plan needs: every request on one target with a route, their permissions merged (write wins); else undefined.
 *  `operation`: the first request's identity, which is the one a refusal is remembered by. A `$ref` path can't be read
 *  before its earlier answer, so it names no operation and no cached refusal is presumed to match it. */
export function planNeed(c: Connection, requests: readonly unknown[], mints: AppMints | undefined): AppNeed | undefined {
  let need: AppNeed | undefined;
  for (const q of requests) {
    if (typeof q !== "object" || q === null || !("method" in q) || !("path" in q) || typeof q.method !== "string" || typeof q.path !== "string" || !URL.canParse(q.path)) return undefined;
    const one = appNeed(c, q.method, new URL(q.path), mints);
    if (!one || (need && need.target.toLowerCase() !== one.target.toLowerCase())) return undefined;
    const permissions: Record<string, Level> = { ...need?.permissions };
    for (const [p, l] of Object.entries(narrowed(one.permissions, "permissions" in q ? q.permissions : undefined))) if (permissions[p] !== "write") permissions[p] = l;
    need = { target: one.target, permissions, identity: one.identity };
  }
  const first = requests[0];
  if (need && typeof first === "object" && first !== null && "method" in first && "path" in first && typeof first.method === "string" && typeof first.path === "string") {
    need = { ...need, operation: operationOf(first.method, first.path) };
  }
  return need;
}

// Apps as callers: an app whose registry entry declares `calls:` gets one credential the kernel mints (`ahqa_`; only its hash is
// kept, in kernel.db), which apps-mcp writes into the app's vault dir (mounted at /run/secrets/AIDENHQ_APP_TOKEN). The token is a
// caller only on the apps' listener (createAppsListener): the connection proxy for the app's own `calls:` and the status of its
// own records, nothing else; the backplane's whoami never knows it. What an app may call, its owner and its app task come from the
// grants table's `apps` (setup writes it from the compile-checked registry) and are read on every call, so an app that is gone
// from it is refused at once; prune drops its token row on the next tick.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { bearer, httpError as fail, sendJson, sha256 } from "./http.ts";
import { Unknown, type Identity } from "./identity.ts";
import type { Rec } from "./records.ts";

/** One app as the grants table holds it: its owning agent's id, its app task and the connection tools it may call. */
export type AppGrant = { owner: string; task: string; calls?: Record<string, string[]> };
const PREFIX = "ahqa_";
const APP = /^[a-z][a-z0-9-]{0,62}$/;
const calls = (g: AppGrant | undefined) => Object.entries(g?.calls ?? {}).filter(([, t]) => Array.isArray(t) && t.length);

export function createAppPrincipal({ db, apps, now = Date.now }: { db: DatabaseSync; apps: () => Record<string, AppGrant>; now?: () => number }) {
  // `next`: a credential issued and not used yet. The current one stays valid until the app first uses `next` (apps-mcp writes it
  // in place, so the running app reads it on its next call): a deploy that fails to install it leaves the app working.
  db.exec("CREATE TABLE IF NOT EXISTS app_tokens (app TEXT PRIMARY KEY, hash TEXT UNIQUE, next TEXT UNIQUE, at INTEGER NOT NULL)");
  const grant = (app: string) => (Object.hasOwn(apps(), app) ? apps()[app] : undefined);
  return {
    /** A new credential for `app` (a deploy replaces its container): the one before it stops working once the app uses this one. */
    issue(app: string): { token: string; task: string } {
      const g = grant(app);
      if (!APP.test(app) || !g?.task || !calls(g).length) throw fail(404, "not_found", `${app.slice(0, 64)} is no app that calls connections`);
      const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
      db.prepare("INSERT INTO app_tokens (app, next, at) VALUES (?, ?, ?) ON CONFLICT(app) DO UPDATE SET next = excluded.next, at = excluded.at").run(app, sha256(token), now());
      return { token, task: g.task };
    },
    revoke(app: string): void { db.prepare("DELETE FROM app_tokens WHERE app = ?").run(app); },
    /** Drops the credential of every app that no longer calls connections (removed, its module off, or its `calls:` gone). */
    prune(): number {
      let n = 0;
      for (const { app } of db.prepare("SELECT app FROM app_tokens").all() as { app: string }[]) if (!calls(grant(app)).length) n += Number(db.prepare("DELETE FROM app_tokens WHERE app = ?").run(app).changes);
      return n;
    },
    /** Each app's task and owner (apps-mcp reads them for in-app requests). */
    tasks: (): Record<string, { task: string; owner: string }> => Object.fromEntries(Object.entries(apps()).filter(([, g]) => g?.task).map(([a, g]) => [a, { task: g.task, owner: g.owner }])),
    /** Who an app token is: the app, its live `calls:` and its app task. Anything else is no caller here. */
    whoami(token: string): Identity {
      if (!token.startsWith(PREFIX)) throw new Unknown("not an app's credential");
      const h = sha256(token);
      const row = db.prepare("SELECT app, next FROM app_tokens WHERE hash = ? OR next = ?").get(h, h) as { app: string; next: string | null } | undefined;
      // Its first use makes the new credential the app's only one.
      if (row && row.next === h) db.prepare("UPDATE app_tokens SET hash = next, next = NULL WHERE app = ? AND next = ?").run(row.app, h);
      const g = row ? grant(row.app) : undefined;
      if (!row || !g?.task || !calls(g).length) throw new Unknown("this app credential is revoked");
      return { kind: "app", app: row.app, name: row.app, agent: "", key: "", roles: [], tools: Object.fromEntries(calls(g).map(([c, t]) => [c, [...t]])), task: g.task, credential: "" };
    },
  };
}
export type AppPrincipal = ReturnType<typeof createAppPrincipal>;

/** A record as its app reads it: anything that may have run without its answer coming back is `unknown`, never success. */
export function appStatus(r: Rec): { id: string; state: "pending" | "done" | "failed" | "unknown" | "refused"; text?: string } {
  const text = r.outcome?.text;
  const out = (state: ReturnType<typeof appStatus>["state"]) => ({ id: r.id, state, ...(text ? { text: text.slice(0, 6000) } : {}) });
  if (["review", "owner", "approved", "claimed"].includes(r.state)) return out("pending");
  if (r.state === "done") return out("done");
  if (r.state === "unknown" || (r.state === "failed" && text?.startsWith("outcome unknown:"))) return out("unknown");
  if (r.state === "failed") return out("failed");
  return out("refused");
}

/**
 * The apps' listener (its own address, on the network only apps and the kernel join): `POST|DELETE /c/<connection>/mcp` (the tool
 * proxy, as the app) and `GET /records/<id>` (one of the app's own records). Nothing else answers.
 */
export function createAppsListener({ principal, proxy, record, log = () => {} }: {
  principal: AppPrincipal;
  proxy: (req: IncomingMessage, res: ServerResponse, connection: string, as: () => Identity) => Promise<void>;
  record: (id: string) => Rec | undefined;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = String(req.url ?? "").split("?")[0] ?? "";
    try {
      const conn = /^\/c\/([a-z0-9_]+)\/mcp$/.exec(path);
      const rec = /^\/records\/(k-[0-9a-f]{16})$/.exec(path);
      if (!conn && !(rec && req.method === "GET")) throw fail(404, "not_found", "no such route");
      let who: Identity;
      try { who = principal.whoami(bearer(req)); } catch (e) { throw fail(401, "unauthorized", (e as Error).message); }
      const token = bearer(req);
      if (conn) return await proxy(req, res, conn[1]!, () => principal.whoami(token));
      const r = record(rec![1]!);
      if (!r || r.requester.kind !== "app" || r.requester.name !== who.app) throw fail(404, "not_found", "no such record of this app");
      return sendJson(res, 200, appStatus(r));
    } catch (err) {
      const e = err as Error & { status?: number; type?: string };
      const status = e.status ?? 500;
      if (status >= 500) log("apps listener error", { url: path, status, err: String(e.message).slice(0, 300) });
      if (!res.headersSent) sendJson(res, status, { error: { code: status, type: e.type ?? "error", message: e.message } });
      else res.destroy();
    }
  };
}

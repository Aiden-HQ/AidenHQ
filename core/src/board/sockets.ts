import type { Http } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";

// `/api/sockets/<module>/<service>/<socket>`: the owner's WebSocket to an endpoint an official module's service declares
// (`services.<name>.sockets`), relayed by the listener. The kernel knows nothing of what passes through. A browser sends
// cookies on a WebSocket from any page and no preflight stops it, so the Origin must be the Board's own.

type SocketDeps = {
  ws: WorkspaceId;
  pool: Pick<Store["pool"], "query">;
  identity: Pick<Identity, "session">;
  origin(): string;
  modules: Pick<ModuleHost, "registry" | "serviceUrl" | "serviceCredential">;
};

const VALUE = /^[A-Za-z0-9_-]{8,128}$/;
const refused = (status: number, code: string, why: string) => Response.json({ code, why }, { status, headers: { "cache-control": "no-store" } });

export function mountSockets(http: Pick<Http, "socket">, d: SocketDeps): void {
  // The declaration, while its module is official, loaded and on. A module with a service stays in the registry until
  // the next start once turned off, so its row is what says whether it is on.
  const declared = async (module: string, service: string, socket: string) => {
    const m = d.modules.registry.modules.get(module);
    if (m?.tier !== "official" || !m.manifest.services || !Object.hasOwn(m.manifest.services, service)) return undefined;
    const s = m.manifest.services[service];
    const found = s?.sockets && Object.hasOwn(s.sockets, socket) ? s.sockets[socket] : undefined;
    if (!s || !found) return undefined;
    const on = await d.pool.query("select 1 from core.modules where workspace_id = $1 and name = $2 and state = 'loaded' and enabled", [d.ws, module]);
    return on.rows.length ? { port: s.port, ...found } : undefined;
  };
  http.socket("/api/sockets/:module/:service/:socket", async (req, params) => {
    const { module = "", service = "", socket = "" } = params;
    if (req.headers.get("origin") !== d.origin()) return refused(403, "cross_site", "this request didn't come from the board's own page");
    const cookie = req.headers.get("cookie") ?? "";
    const signedIn = async () => {
      const s = await d.identity.session(cookie);
      return s?.role === "owner" && s.workspace === d.ws;
    };
    if (!(await signedIn())) return refused(401, "signed_out", "sign in");
    const found = await declared(module, service, socket);
    if (!found) return refused(404, "not_found", "no such socket");
    const given = new URL(req.url).searchParams;
    const query = new URLSearchParams();
    for (const k of found.query) {
      const v = given.get(k) ?? "";
      if (!VALUE.test(v)) return refused(400, "invalid_input", `${k} is missing or malformed`);
      query.set(k, v);
    }
    const bearer = await d.modules.serviceCredential(module, service);
    if (!bearer) return refused(503, "no_credential", "the service's credential isn't ready");
    const url = new URL(found.path, d.modules.serviceUrl(module, service, found.port).replace(/^http/, "ws"));
    url.search = query.toString();
    return {
      url: url.href,
      headers: { authorization: `Bearer ${bearer}` },
      alive: async () => (await declared(module, service, socket)) !== undefined && (await signedIn()),
    };
  });
}

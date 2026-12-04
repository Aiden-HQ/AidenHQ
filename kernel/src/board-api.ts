// The board's calls to module services, through the kernel with the board's key: the board reaches a module service's own HTTP
// routes without a network of its own to it and holds none of the modules' keys. Two routes, one forward:
//   /v1/board-api/<module>/<path>  the module's board API (module.yaml providers.board: { url: http://<service>:<port>, auth:
//                                  <one of its secrets> }): any plain path;
//   /v1/signin/<module>/<path>     its sign-in (compiled from board.signins or the upstream connection: `<module>_auth_token`
//                                  to the sign-in service) and its setup flow's pairing (`<module>_pair_token` to the pair_url's
//                                  service): only the sign-in and pairing paths below, nothing else of those services.
// The kernel adds the module's secret as the bearer and passes the method, path, query and JSON body through, and the answer back
// as it came (bounded).
import { request } from "node:http";
import type { Resolver } from "./net.ts";

export type BoardApiDecl = { url: string; auth_secret: string };
/** A module's sign-in targets (config/kernel modules.json `signin`): its sign-in service, and its pairing service. */
export type SigninDecl = { auth?: BoardApiDecl; pair?: BoardApiDecl };
const MAX = 4_000_000;
/** What the board's sign-ins call on a sign-in service (services/board/src/mcpauth.ts, google.ts). */
export const SIGNIN_PATH = /^\/auth\/(status|check|scopes|start|finish|device|device\/cancel|device\/secret|phone|disconnect|primary)$/;
/** What a setup flow calls on its pairing service (services/board/src/setup-flows.ts). */
export const PAIR_PATH = /^\/(pair|setup\/app)$/;

type Answer = { status: number; body: string };
const said = (status: number, error: string): Answer => ({ status, body: JSON.stringify({ error }) });

/** One call to a module service with its secret as the bearer. Unreachable: 503; no answer in time: 504. */
export function forward(resolver: Resolver, secret: (name: string) => string, module: string, d: BoardApiDecl, base: string, method: string, path: string, query: string, body: string | undefined, timeoutMs: number): Promise<Answer> {
  const url = `${base}${path}${query}`;
  return resolver.resolve(url).then((to) => new Promise<Answer>((ok) => {
    const req = request({ host: to.host, port: to.port, path: to.path, method, timeout: timeoutMs, headers: { authorization: `Bearer ${secret(d.auth_secret)}`, ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      let n = 0;
      res.on("data", (c: Buffer) => ((n += c.length) <= MAX ? chunks.push(c) : res.destroy()));
      res.on("end", () => ok({ status: res.statusCode ?? 502, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => {});
      // Cut off (too large, or the module dropped it mid-body): no 'end' comes, so it is answered here (ok() settles once).
      res.on("close", () => { if (!res.complete || n > MAX) ok(said(502, n > MAX ? `${module}'s answer is too large` : `${module} broke off its answer`)); });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timed out"), { timeout: true })));
    req.on("error", (e: Error & { timeout?: boolean }) => (resolver.forget(url), ok(e.timeout ? said(504, `${module} didn't answer in time`) : said(503, `${module} isn't reachable (${e.message})`))));
    req.end(body);
  }), (e: Error) => said(503, `${module} isn't reachable (${e.message})`));
}

export function createBoardApi({ decl, secret, resolver }: { decl: (module: string) => BoardApiDecl | undefined; secret: (name: string) => string; resolver: Resolver }) {
  return async function call(module: string, method: string, path: string, query: string, body: string | undefined): Promise<Answer> {
    const d = decl(module);
    if (!d) return said(404, `${module} has no board API`);
    if (!/^\/[\w\-/.]*$/.test(path) || path.includes("..")) return said(400, "a plain path");
    return forward(resolver, secret, module, d, d.url.replace(/\/+$/, ""), method, path, query, body, 20_000);
  };
}
export type BoardApi = ReturnType<typeof createBoardApi>;

/** The sign-in route: exactly the sign-in paths to the module's sign-in service, the pairing paths to its pairing service. */
export function createSigninApi({ decl, secret, resolver }: { decl: (module: string) => SigninDecl | undefined; secret: (name: string) => string; resolver: Resolver }) {
  return async function call(module: string, method: string, path: string, query: string, body: string | undefined): Promise<Answer> {
    const d = decl(module);
    const target = SIGNIN_PATH.test(path) ? d?.auth : PAIR_PATH.test(path) ? d?.pair : undefined;
    if (!target) return said(404, `${module} has no sign-in at ${path.slice(0, 60)}`);
    // A setup flow's app call makes a vendor app (up to 45 s on the board); every other call answers within its own 20 s.
    // The target's own base path is kept: a connector serves each connection's sign-in under /c/<name>.
    return forward(resolver, secret, module, target, target.url.replace(/\/+$/, ""), method, path, query, body, 50_000);
  };
}
export type SigninApi = ReturnType<typeof createSigninApi>;

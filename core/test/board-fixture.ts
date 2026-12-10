import { boardRoutes, isRaw, isRefusal, refusalBody, statusOf, type AnyRoute, type BoardDeps, type BoardPorts, type Route } from "../src/board/index.ts";
import type { UserId } from "../src/kinds/index.ts";
import { world } from "./fixture.ts";

type Opts = Parameters<typeof world>[0] & { ports?: BoardPorts; summary?: BoardDeps["summary"] };

/** A running core with the Board's routes composed over it. `call` is the gate without the HTTP: it runs a route's handler and parses the answer with the route's own output schema. */
export async function boardWorld(o: Opts = {}) {
  const w = await world(o);
  const now = () => new Date(Date.now() + w.clock.offsetMs);
  const all = boardRoutes({
    store: w.core.store,
    settings: w.core.settings,
    writes: w.core.writes,
    work: { engine: w.core.engine, now, attests: () => false },
    ...(o.ports ? { ports: o.ports } : {}),
    ...(o.summary ? { summary: o.summary } : {}),
  });
  const json = all.filter((r): r is Route => !isRaw(r));
  const find = (method: string, path: string): Route => {
    const r = json.find((x) => x.method === method && x.path === path);
    if (!r) throw new Error(`no route ${method} ${path}`);
    return r;
  };
  async function call(method: "GET" | "POST", path: string, c: { input?: unknown; params?: Record<string, string>; user?: UserId | null } = {}) {
    const r = find(method, path);
    const user = c.user === null ? undefined : (c.user ?? w.ownerId);
    const out = await r.handle({ ws: w.ws, ...(user ? { user } : {}), via: "board", input: c.input ?? {}, params: c.params ?? {}, req: new Request("http://board.test/") });
    if (isRefusal(out)) return { status: statusOf(out.code), body: refusalBody(out) };
    // What the web receives: wire JSON, parsed by the route's own contract.
    return { status: 200, body: r.output.parse(JSON.parse(JSON.stringify(out))) };
  }
  return { ...w, routes: all as AnyRoute[], json, call, now };
}
export type BoardWorld = Awaited<ReturnType<typeof boardWorld>>;

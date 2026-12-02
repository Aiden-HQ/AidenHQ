// The connector's config: every connection it serves, pulled from the kernel (GET /v1/connections/served) and kept in memory.
// Credentials never travel in it: a header value or OAuth client secret is a file path, read where it is used.
import { existsSync, readFileSync } from "node:fs";
import type { Logger } from "pino";
import { z } from "zod";

const Auth = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("oauth"), client_id: z.string().optional(), client_secret_file: z.string().optional() }),
  z.object({ mode: z.literal("header"), header: z.string(), secret_file: z.string() }),
  z.object({ mode: z.literal("none") }),
]);

export const Served = z.object({
  name: z.string(),
  module: z.string(),
  kind: z.enum(["mcp", "http"]),
  url: z.string().optional(),
  url_file: z.string().optional(),
  auth: Auth,
  revision: z.number(),
  instructions: z.string(),
  lead: z.record(z.string(), z.string()).optional(),
  deny: z.array(z.string()).optional(),
  timeout_s: z.number().optional(),
  base_path: z.string().optional(),
  /** Its sign-in's folder under the state dir (a listed connection's name and the revision it was added at); default its name. */
  state: z.string().regex(/^[a-z0-9_][a-z0-9_.-]*$/).optional(),
});
export type Served = z.infer<typeof Served>;

export const readFile = (file: string | undefined) => (file && existsSync(file) ? readFileSync(file, "utf8").trim() : "");

export interface Store {
  /** The connection's config; `revision` (a request's x-aidenhq-revision) differing from the cached one refetches first. */
  get(name: string, revision?: number): Promise<Served | undefined>;
  count(): number;
  /** Called with each connection the kernel no longer serves (removed): its sign-in must not outlive it. */
  onGone(fn: (name: string) => void): void;
}

export function createStore(o: { kernelUrl: string; tokenFile: string; log: Logger; ttlMs?: number; fetchImpl?: typeof fetch }): Store {
  let cache = new Map<string, Served>();
  let fetchedAt = 0;
  let inflight: Promise<void> | undefined;
  let gone: (name: string) => void = () => {};
  const refetch = () =>
    (inflight ??= (async () => {
      try {
        const r = await (o.fetchImpl ?? fetch)(`${o.kernelUrl}/v1/connections/served`, { headers: { authorization: `Bearer ${readFile(o.tokenFile)}` }, signal: AbortSignal.timeout(10_000) });
        if (!r.ok) throw new Error(`status ${r.status}`);
        const { connections } = z.object({ connections: z.array(Served) }).parse(await r.json());
        const next = new Map(connections.map((c) => [c.name, c]));
        for (const name of cache.keys()) if (!next.has(name)) gone(name);
        cache = next;
        fetchedAt = Date.now();
      } catch (err) {
        o.log.error({ err: String(err).slice(0, 300) }, "the kernel's connection list is unavailable; keeping the last one");
        fetchedAt = Date.now();
      }
    })().finally(() => { inflight = undefined; }));
  return {
    async get(name, revision) {
      const cached = cache.get(name);
      if (!cached || (revision !== undefined && cached.revision !== revision) || Date.now() - fetchedAt > (o.ttlMs ?? 5000)) await refetch();
      return cache.get(name);
    },
    count: () => cache.size,
    onGone: (fn) => { gone = fn; },
  };
}

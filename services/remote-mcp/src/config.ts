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
  /** Its `url_file` holds the owner's per-company address (a secret declared `setup.address: true`), so a status may report it. */
  address: z.boolean().optional(),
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
  /** Called with each connection lifetime the kernel no longer serves (removed, or re-added): its sign-in must not outlive it. */
  onGone(fn: (was: Served) => void): void;
}

export function createStore(o: { kernelUrl: string; tokenFile: string; log: Logger; ttlMs?: number; fetchImpl?: typeof fetch }): Store {
  let cache = new Map<string, Served>();
  let fetchedAt = 0;
  let inflight: Promise<void> | undefined;
  let gone: (was: Served) => void = () => {};
  const refetch = () =>
    (inflight ??= (async () => {
      try {
        const r = await (o.fetchImpl ?? fetch)(`${o.kernelUrl}/v1/connections/served`, { headers: { authorization: `Bearer ${readFile(o.tokenFile)}` }, signal: AbortSignal.timeout(10_000) });
        if (!r.ok) throw new Error(`status ${r.status}`);
        const { connections } = z.object({ connections: z.array(Served) }).parse(await r.json());
        const next = new Map(connections.map((c) => [c.name, c]));
        // Only a listed connection's lifetime (`state`) ends here: a shipped one's sign-in is never dropped on a list change.
        for (const [name, was] of cache) if (was.state && next.get(name)?.state !== was.state) gone(was);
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

// The kernel's one HTTP listener: modules register routes on it (sign-in now, webhooks in phase 4). It binds loopback
// by default; the Board forwards the paths it serves on its own origin. Bodies are capped, and an unexpected error
// answers 500 without detail. Bun's router matches the `:name` segments; a route added after start reloads it.

export type Handler = (req: Request, params: Record<string, string>) => Response | Promise<Response>;
export type Http = {
  route(method: "GET" | "POST", pattern: string, h: Handler): void;
  readonly port: number;
  readonly url: string;
  stop(): Promise<void>;
};

const MAX_BODY = 64 * 1024;
type Methods = Partial<Record<"GET" | "POST", (req: Bun.BunRequest) => Promise<Response>>>;

const notFound = () => new Response("not found", { status: 404 });

export function startHttp(o: { port: number; hostname?: string }): Http {
  const routes: Record<string, Methods> = {};
  const server = Bun.serve({ hostname: o.hostname ?? "127.0.0.1", port: o.port, maxRequestBodySize: MAX_BODY, routes, fetch: notFound });
  const port = server.port ?? o.port;
  return {
    route(method, pattern, h) {
      const methods = (routes[pattern] ??= {});
      if (methods[method]) throw new Error(`http: ${method} ${pattern} is already registered`);
      methods[method] = async (req) => {
        try {
          return await h(req, req.params);
        } catch (err) {
          console.error(`http: ${req.method} ${new URL(req.url).pathname} failed`, err);
          return new Response("internal error", { status: 500 });
        }
      };
      server.reload({ routes, fetch: notFound });
    },
    port,
    url: `http://${o.hostname ?? "127.0.0.1"}:${port}`,
    async stop() {
      await server.stop(true);
    },
  };
}

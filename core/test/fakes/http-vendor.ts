import { createServer } from "node:http";

// A vendor's REST API: it answers each request as the test tells it (a recorded body and status, or a dropped
// connection) and records every request it receives, with the exact bytes of its body.

export type Seen = { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: Buffer };
type HttpAnswer = { status: number; body?: unknown; headers?: Record<string, string> } | { drop: true };

export async function fakeHttp() {
  const seen: Seen[] = [];
  // `n` is the request's index among those received since the vendor started.
  const state = { answer: (_r: Seen, _n: number): HttpAnswer | Promise<HttpAnswer> => ({ status: 200, body: {} }) };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const r: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(parts) };
      seen.push(r);
      void Promise.resolve(state.answer(r, seen.length - 1)).then((a) => {
        if (res.destroyed) return;
        if ("drop" in a) return void req.socket.destroy();
        res.writeHead(a.status, { "content-type": "application/json", ...a.headers }).end(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    seen,
    state,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

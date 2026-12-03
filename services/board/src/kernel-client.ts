// The board's one way to call the kernel: its address plus the board's key. Every kernel read and write goes through `kernelCall`,
// so the authorization header, the JSON body and the deadline are written once. Callers keep their own reading of the answer.
export type Kernel = { url: string; token: string };

/**
 * One request to the kernel as the board. A `body` makes it a POST of JSON; `method` names another (default GET). `ms` is the
 * deadline (default 15 s); `headers` adds to the key's own; `fetchFn` stands in for fetch. Resolves to the raw Response: the caller reads status and body.
 */
export function kernelCall(k: Kernel, path: string, o: { body?: unknown; method?: string; ms?: number; headers?: Record<string, string>; fetchFn?: typeof fetch } = {}): Promise<Response> {
  const method = o.method ?? (o.body === undefined ? undefined : "POST");
  return (o.fetchFn ?? fetch)(`${k.url}${path}`, {
    ...(method ? { method } : {}),
    headers: { authorization: `Bearer ${k.token}`, ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...o.headers },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    signal: AbortSignal.timeout(o.ms ?? 15_000),
  });
}

// The few Chrome DevTools Protocol calls the call page needs, over one WebSocket.
import { z } from "zod";

const Answer = z.object({ id: z.number().optional(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional(), method: z.string().optional() });

export type Cdp = { send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>; on(method: string, then: () => void): void; close(): void };

export async function cdp(url: string): Promise<Cdp> {
  const ws = new WebSocket(url);
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const listeners = new Map<string, () => void>();
  let id = 0;
  ws.onmessage = (m) => {
    const a = Answer.parse(JSON.parse(String(m.data)));
    if (a.method) listeners.get(a.method)?.();
    const w = a.id === undefined ? undefined : waiting.get(a.id);
    if (a.error) w?.reject(new Error(a.error.message));
    else w?.resolve(a.result);
  };
  ws.onclose = () => {
    for (const w of waiting.values()) w.reject(new Error("the page is gone"));
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("the browser did not answer"));
  });
  return {
    async send(method, params = {}, timeoutMs = 15_000) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("the page is gone");
      const mine = ++id;
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      waiting.set(mine, { resolve, reject });
      const timer = setTimeout(() => reject(new Error(`${method} did not answer`)), timeoutMs);
      ws.send(JSON.stringify({ id: mine, method, params }));
      try {
        return await promise;
      } finally {
        clearTimeout(timer);
        waiting.delete(mine);
      }
    },
    on: (method, then) => void listeners.set(method, then),
    close: () => ws.close(),
  };
}

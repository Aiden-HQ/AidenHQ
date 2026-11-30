// Reports for one org reach the kernel in the order observed: a need (POST /v1/connections/need) and a clear (POST /v1/connections/ok) are unawaited, so unordered the kernel could re-add a row the owner already fixed.
// Chained per lowercased org (logins are case-insensitive); an earlier report's failure never blocks the next.

const chains = new Map<string, Promise<unknown>>();

export function inOrgOrder<T>(org: string, send: () => Promise<T>): Promise<T> {
  const key = org.toLowerCase();
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.then(send, send);
  const settled = run.then(() => undefined, () => undefined);
  chains.set(key, settled);
  void settled.then(() => { if (chains.get(key) === settled) chains.delete(key); });
  return run;
}

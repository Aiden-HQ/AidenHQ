// Polls a condition the system reaches asynchronously (a worker claiming, a run resuming) until it is truthy, so a count of 0 waits
// too; fails loudly on timeout.
export async function until<T>(what: string, fn: () => Promise<T | undefined | null | false | 0 | "">, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

// Passes until the router has passed every event in the log: one pass may end, on its time budget, between any two.
export const routed = (w: { core: { pass(): Promise<unknown> }; q(sql: string): Promise<unknown[]> }) =>
  until("the router reaches the log's head", async () => {
    await w.core.pass();
    return (await w.q("select 1 from core.subscriptions r join events.heads h on h.workspace_id = r.workspace_id where r.owner_kind = 'router' and r.position >= h.position")).length === 1;
  });

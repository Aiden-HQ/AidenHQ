import type { Config } from "../config/index.ts";
import { startEngine, type Engine } from "../engine/index.ts";
import { createIdentity } from "../identity/index.ts";
import { migrate, openStore, type Store } from "../store/index.ts";
import type { ToolPorts } from "../writes/index.ts";
import { attemptHandler, startConsumer, startScheduler, type AttemptBody, type WorkDeps } from "../work/index.ts";

type CoreDeps = {
  body: AttemptBody;
  secret(name: string): string;
  now?(): Date;
  attests?(connection: string): boolean;
  leaseSeconds?: number;
  retry?: { attempts: number; baseSeconds: number };
  replyExpiryMs?: number;
  // The module host's tool registry, which the write record calls; absent, no tools are wired.
  tools?: ToolPorts;
};

const migrations = new URL("../../migrations/", import.meta.url);

// The composition root: migrate as the owner, then run everything else as the app role, wiring implementations into ports.
export async function startCore(cfg: Config, deps: CoreDeps): Promise<{ store: Store; engine: Engine; pass(): Promise<void>; close(): Promise<void> }> {
  const owner = openStore(cfg, { role: "owner" });
  try {
    await migrate(owner, migrations);
  } finally {
    await owner.close();
  }
  const store = openStore(cfg);
  const identity = createIdentity(store, deps.secret);
  const base = { now: deps.now ?? (() => new Date()), attests: deps.attests ?? (() => false) };
  const started = await startEngine(
    store,
    (engine) => {
      const work: WorkDeps = { ...base, engine };
      return { attempt: attemptHandler({ ...work, store, mint: identity.mintAgentToken, ...(deps.replyExpiryMs ? { replyExpiryMs: deps.replyExpiryMs } : {}) }, deps.body) };
    },
    { leaseSeconds: deps.leaseSeconds ?? 120, ...(deps.retry ? { retry: deps.retry } : {}) },
  );
  const work: WorkDeps = { ...base, engine: started.engine };
  const scheduler = startScheduler(store, work);
  const consumer = startConsumer(store, work);
  return {
    store,
    engine: started.engine,
    async pass() {
      await consumer.pass();
      await scheduler.pass();
    },
    async close() {
      await consumer.close();
      await scheduler.close();
      await started.close();
      await store.close();
    },
  };
}

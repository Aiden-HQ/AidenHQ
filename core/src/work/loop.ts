import { AsyncLocalStorage } from "node:async_hooks";

type Held = { hold(): Promise<() => void> };
/** Every loop made while a scope runs registers in it: `holdScope` then holds them all, whoever starts them later. */
const scope = new AsyncLocalStorage<Set<Held>>();
export const inLoopScope = <T>(loops: Set<Held>, f: () => T): T => scope.run(loops, f);

// Runs a pass on every kick, never two at once; a kick during a pass runs one more pass after it.
// `hold` stops the loop between passes: it resolves once no pass is running, kicks are remembered, and the release runs
// the pass they asked for (a test world holds every loop while it puts the database back).
// `settle` names work the pass starts beside itself (a vendor reconcile, a volume trim): a hold waits for it too.
export function serialPass(name: string, pass: () => Promise<void>, backstopMs: number, settle?: () => Promise<unknown> | undefined) {
  let running: Promise<void> | undefined;
  let again = false;
  let held = 0;
  const free: (() => void)[] = [];
  let closed = false;
  const kick = () => {
    if (running || held) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        await pass().catch((err: unknown) => console.error(`${name}: pass failed`, err));
      } while (again && !held);
      running = undefined;
    })();
  };
  const timer = setInterval(kick, backstopMs);
  kick();
  const loop = {
    kick,
    // Resolves once a pass that began after the call has ended (after the release, when held).
    async run() {
      while (held && !closed) await new Promise<void>((r) => free.push(r));
      if (closed) return;
      kick();
      while (running) await running;
    },
    async hold(): Promise<() => void> {
      held++;
      while (running) await running;
      await settle?.();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--held > 0) return;
        if (again) kick();
        free.splice(0).forEach((r) => r());
      };
    },
    async close() {
      clearInterval(timer);
      closed = true;
      held = 0;
      free.splice(0).forEach((r) => r());
      while (running) await running;
    },
  };
  scope.getStore()?.add(loop);
  return loop;
}

/** Work that runs beside the loops (a source reconcile): a hold in the scope waits for it to end. */
export function holdWaits(settle: () => Promise<unknown> | undefined): void {
  scope.getStore()?.add({ hold: async () => (await settle(), () => undefined) });
}

/** Holds every loop in the scope, resolves when none is mid-pass; the release lets them all run again. */
export async function holdLoops(loops: Set<Held>): Promise<() => void> {
  const releases = await Promise.all([...loops].map((l) => l.hold()));
  return () => releases.forEach((r) => r());
}

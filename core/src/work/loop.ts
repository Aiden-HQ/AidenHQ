// Runs a pass on every kick, never two at once; a kick during a pass runs one more pass after it.
// `hold` stops the loop between passes: it resolves once no pass is running, kicks are remembered, and the release runs
// the pass they asked for (a test world holds every loop while it puts the database back).
export function serialPass(name: string, pass: () => Promise<void>, backstopMs: number) {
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
  return {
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
}

/** Holds every loop given, resolves when none is mid-pass; the returned release lets them all run again. */
export async function holdAll(loops: ({ hold(): Promise<() => void> } | undefined)[]): Promise<() => void> {
  const releases = await Promise.all(loops.map((l) => l?.hold()));
  return () => releases.forEach((r) => r?.());
}

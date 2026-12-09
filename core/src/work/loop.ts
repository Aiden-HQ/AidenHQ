// Every live loop's kick, so a test that moved the clock or waits on state can run them now instead of at their backstop.
export const liveKicks = new Set<() => void>();
export const kickAll = () => { for (const k of liveKicks) k(); };

// Runs a pass on every kick, never two at once; a kick during a pass runs one more pass after it.
export function serialPass(name: string, pass: () => Promise<void>, backstopMs: number) {
  let running: Promise<void> | undefined;
  let again = false;
  const kick = () => {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        await pass().catch((err: unknown) => console.error(`${name}: pass failed`, err));
      } while (again);
      running = undefined;
    })();
  };
  const timer = setInterval(kick, backstopMs);
  liveKicks.add(kick);
  kick();
  return {
    kick,
    async run() {
      kick();
      while (running) await running;
    },
    async close() {
      clearInterval(timer);
      liveKicks.delete(kick);
      while (running) await running;
    },
  };
}

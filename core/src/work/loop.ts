// Runs a pass on every kick, never two at once; a kick during a pass runs one more pass after it.
export function serialPass(name: string, pass: () => Promise<void>, backstopMs: number) {
  let running: Promise<void> | undefined;
  let again = false;
  let closing = false;
  const kick = () => {
    if (closing) return;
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
  kick();
  return {
    kick,
    async run() {
      kick();
      while (running) await running;
    },
    async close() {
      // The running pass finishes; nothing, not even a pass's own catch-up kick, starts another.
      closing = true;
      again = false;
      clearInterval(timer);
      while (running) await running;
    },
  };
}

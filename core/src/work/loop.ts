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

// A pass run only when kicked (no timer), never two at once, a kick during a pass running one more after it, and a pass that
// says more is waiting kicking itself; `exclusive` runs other work in the same line, between passes.
export function serialLane(name: string, pass: () => Promise<boolean>) {
  let tail: Promise<void> = Promise.resolve();
  let queued = false;
  let closing = false;
  const kick = () => {
    if (closing || queued) return;
    queued = true;
    tail = tail.then(async () => {
      queued = false;
      // A pass queued before a close never begins: a drain only waits for what is already running.
      if (closing) return;
      const more = await pass().catch((err: unknown) => (console.error(`${name}: pass failed`, err), false));
      if (more) kick();
    });
  };
  const idle = async () => {
    for (let t = tail; ; t = tail) {
      await t;
      if (t === tail) return;
    }
  };
  return {
    kick,
    idle,
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn);
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    async close() {
      closing = true;
      await idle();
    },
  };
}

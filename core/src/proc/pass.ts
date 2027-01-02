// The kernel's background-work primitives: passes, single flights, serial lanes and deadlines. The host updater is compiled on
// its own (it imports only `kinds`) and keeps its own loops.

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
// says more is waiting kicking itself; a kick settles once the pass it queued or joined has run. `exclusive` runs other work
// in the same line, between passes.
export function serialLane(name: string, pass: () => Promise<boolean>) {
  let tail: Promise<void> = Promise.resolve();
  // The pass queued and not begun yet, which a kick joins; it settles once that pass has run.
  let queued: Promise<void> | undefined;
  let closing = false;
  const kick = (): Promise<void> => {
    if (closing) return Promise.resolve();
    if (queued) return queued;
    const run = tail.then(async () => {
      queued = undefined;
      // A pass queued before a close never begins: a drain only waits for what is already running.
      if (closing) return;
      const more = await pass().catch((err: unknown) => (console.error(`${name}: pass failed`, err), false));
      if (more) void kick();
    });
    queued = run;
    tail = run;
    return run;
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

// Runs `fn` unless a run is still going: a call meanwhile starts nothing and resolves at once. `idle` waits for the running one.
export function singleFlight<A extends unknown[]>(fn: (...a: A) => Promise<unknown>) {
  let running: Promise<unknown> | undefined;
  return {
    get busy() {
      return running !== undefined;
    },
    run(...a: A): Promise<void> {
      if (running) return Promise.resolve();
      const run = fn(...a).finally(() => {
        running = undefined;
      });
      running = run.catch(() => undefined);
      return run.then(() => undefined);
    },
    async idle() {
      await running;
    },
  };
}

// Runs each function given for a key after the one before it for that key has settled; keys run side by side. Each caller
// gets its own function's outcome.
export function keyedSerial<K>() {
  const tails = new Map<K, Promise<unknown>>();
  return <T>(key: K, fn: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, settled);
    void settled.then(() => tails.get(key) === settled && tails.delete(key));
    return run;
  };
}

// `p`'s outcome, or `onLate`'s once `ms` passes first (undefined without one); `p` goes on, and nothing waits for it.
export function within<T>(p: Promise<T>, ms: number): Promise<T | undefined>;
export function within<T, L>(p: Promise<T>, ms: number, onLate: () => L): Promise<T | L>;
export async function within<T, L>(p: Promise<T>, ms: number, onLate?: () => L): Promise<T | L | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<L | undefined>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onLate?.());
      } catch (err) {
        reject(err);
      }
    }, Math.max(0, ms));
    // Nothing waits on the deadline itself: a promise that can never settle does not hold the process open.
    timer.unref?.();
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Steps of one loop, each under its own deadline. A step whose work outlived its deadline stays here until it settles: the
// next run skips that name rather than stacking another copy of the same abandoned work. Abandoned, failed or slow work is
// logged with the step's duration and the caller goes on: a stall must name itself, and a later step never waits for it. A
// quick success says nothing: steps run every second, and their lines would crowd everything else out of the journal.
type StepObserver = (loop: string, ms: number, outcome: "ok" | "overran" | "failed") => void;
let stepObserver: StepObserver | undefined;
/** Product telemetry's liveness sampler (lifecycle/telemetry-health.ts) sees each step's loop, duration and outcome; one at a time. */
export function observeSteps(fn: StepObserver | undefined): void {
  stepObserver = fn;
}

const SLOW_STEP_MS = 1_000;

export function steps(loop: string) {
  const inflight = new Map<string, Promise<unknown>>();
  const log = (step: string, ms: number, outcome: "ok" | "overran" | "failed" | "skipped", more: Record<string, unknown> = {}) => {
    try {
      if (outcome !== "skipped") stepObserver?.(loop, ms, outcome);
    } catch {
      // ignore: a sample that fails to count never changes the step's outcome.
    }
    return JSON.stringify({ msg: `${loop} step`, step, ms, outcome, ...more });
  };
  return async <T>(name: string, budgetMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    if (inflight.has(name)) {
      console.warn(log(name, 0, "skipped", { why: "an earlier run is still in flight" }));
      return undefined;
    }
    const began = performance.now();
    const ctl = new AbortController();
    try {
      const work = run(ctl.signal);
      work.catch(() => undefined);
      inflight.set(name, work);
      const settle = () => {
        if (inflight.get(name) === work) inflight.delete(name);
      };
      work.then(settle, settle);
      const first = await within(
        work.then((value) => ({ value })),
        Math.max(1, budgetMs),
        () => {
          ctl.abort(new Error(`${name} ran past its ${budgetMs} ms bound`));
          return undefined;
        },
      );
      const ms = Math.round(performance.now() - began);
      if (!first) {
        console.warn(log(name, ms, "overran", { budget_ms: budgetMs }));
        return undefined;
      }
      // `log` tells the observer of every step, so it runs for a quick one too.
      const line = log(name, ms, "ok");
      if (ms >= SLOW_STEP_MS) console.info(line);
      return first.value;
    } catch (err) {
      console.warn(log(name, Math.round(performance.now() - began), "failed", { error: err instanceof Error ? err.message : String(err) }));
      return undefined;
    }
  };
}

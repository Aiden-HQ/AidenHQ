import { until } from "./until.ts";

// Holds every password check (hash and verify) until the returned release runs: how a test keeps checks in flight, where the
// preload's hash (test/preload.ts) would otherwise finish at once.
/** Better Auth's own scrypt hash and verify for the rest of the file's tests (the preload's digest otherwise). */
export function realPasswords(on = true): void {
  (globalThis as { __realPasswords?: boolean }).__realPasswords = on;
}

function holdPasswordChecks(): () => void {
  let release!: () => void;
  (globalThis as { __passwordGate?: Promise<void> | undefined }).__passwordGate = new Promise<void>((ok) => (release = ok));
  return () => {
    (globalThis as { __passwordGate?: Promise<void> | undefined }).__passwordGate = undefined;
    release();
  };
}

/**
 * Fires `n` calls with every password check held, waits for the `refused` that answer without one, runs `during` while the rest
 * still hold their checks (the cap is full then), then lets the rest finish.
 */
export async function burstHeld<T>(n: number, refused: number, fire: (i: number) => Promise<T>, during?: () => Promise<unknown>): Promise<T[]> {
  const release = holdPasswordChecks();
  try {
    const calls = Array.from({ length: n }, (_, i) => fire(i));
    let answered = 0;
    for (const c of calls) void c.then(() => answered++, () => answered++);
    await until(`${refused} calls answered while the password checks were held`, async () => answered >= refused && true);
    await during?.();
    release();
    return await Promise.all(calls);
  } finally {
    release();
  }
}

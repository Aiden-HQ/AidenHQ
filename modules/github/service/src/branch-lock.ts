// One destructive step per branch at a time: a publish (service.ts) pushes a branch then opens/updates its PR and records the owner (notePrTask), while ship's abandon (ship-routes.ts) and the daily branch sweep (branch-sweep.ts) delete; a delete landing between the push and the ownership write would destroy the ref a successor just pushed. Keyed by repo and branch; re-entrant per async call chain (`heldByMe`) so nested locked steps can't deadlock.
import { AsyncLocalStorage } from "node:async_hooks";

const held = new Map<string, Promise<void>>();
const heldByMe = new AsyncLocalStorage<Set<string>>();

export async function withBranch<T>(repo: string, branch: string, fn: () => Promise<T>): Promise<T> {
  const key = `${repo.toLowerCase()}|${branch.toLowerCase()}`;
  const mine = heldByMe.getStore();
  if (mine?.has(key)) return fn(); // this call chain already holds it: never wait on itself
  const prior = held.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const chained = prior.then(() => gate); // the next caller waits for this one, however this one ends
  held.set(key, chained);
  // ignore: the lock's tail ignores a failed step; its own caller gets the error
  await prior.catch(() => undefined);
  const held2 = new Set(mine ?? []);
  held2.add(key);
  try {
    return await heldByMe.run(held2, fn);
  } finally {
    release();
    if (held.get(key) === chained) held.delete(key);
  }
}

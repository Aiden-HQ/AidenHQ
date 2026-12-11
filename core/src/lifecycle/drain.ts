// SIGTERM (plan p7, Task 1): stop claiming at once, give in-flight steps up to `graceMs` to finish, then exit 0. A step still
// running resumes from the journal when its lease expires.
import { DRAIN_MS } from "../kinds/index.ts";

// When the pause began (`POST /v1/drain` or this drain, whichever came first): a kernel the updater already drained spends only
// what is left of the grace on SIGTERM.
let began: number | undefined;
export const markDrain = (at = performance.now()) => void (began ??= at);
export const forgetDrain = () => void (began = undefined);

export async function drain(core: { pause(): void; close(): Promise<void> }, graceMs = DRAIN_MS): Promise<void> {
  markDrain();
  core.pause();
  const left = Math.max(0, graceMs - (performance.now() - (began ?? performance.now())));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    core.close().catch((err: unknown) => console.error("lifecycle: closing failed", err)),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, left))),
  ]);
  clearTimeout(timer);
}

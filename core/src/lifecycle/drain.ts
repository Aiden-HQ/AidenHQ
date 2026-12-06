// SIGTERM (plan p7, Task 1): stop claiming at once, give in-flight steps up to `graceMs` to finish, then exit 0. A step still
// running resumes from the journal when its lease expires.
export const DRAIN_MS = 20_000;

export async function drain(core: { pause(): void; close(): Promise<void> }, graceMs = DRAIN_MS): Promise<void> {
  core.pause();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    core.close().catch((err: unknown) => console.error("lifecycle: closing failed", err)),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs))),
  ]);
  clearTimeout(timer);
}

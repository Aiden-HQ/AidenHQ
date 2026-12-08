import { head } from "./fence.ts";

// How much of a task's conversation a run reads, in both runtimes (legacy dispatch's `threadSection`): each comment cut to
// THREAD_EACH characters, the newest kept until THREAD_BUDGET, the older ones left out and counted.

export const THREAD_EACH = 6000;
export const THREAD_BUDGET = 40_000;

/** One comment as a run reads it: cut at THREAD_EACH characters, saying so. */
export const cutComment = (s: string) => (s.length > THREAD_EACH ? `${head(s, THREAD_EACH)}\n… (cut)` : s);

/** The note a run reads where older comments were left out for length; "" when none were. */
export const leftOut = (n: number) => (n ? `(${n} older comment${n === 1 ? "" : "s"} left out for length.)` : "");

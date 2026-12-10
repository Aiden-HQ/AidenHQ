import type { ProgressFact } from "../../launcher/protocol.ts";

// An agent box that makes no substantive progress for the window is stopped (legacy dispatch's 35 minutes; ADR 0024). Progress is
// what the harness adapters record (image/runner/harness-*.ts, launcher/protocol.ts `ProgressFact`): work that finished (`step`) or
// output from a call still running (`busy`). A shell command repeated with the same result (a `cat`, a `git status` in a loop) counts
// once. A call that only started is none, so a silent hung `sleep` is stopped like any silence
// (and a command silent past the window, a quiet build too, is stopped and resumes on its thread). The window runs from the
// generation's start (the launcher's view), never from when a kernel first saw the box: a restart that replays the generation's
// progress file reaches the same verdict.

export const WINDOW_MS = 35 * 60_000;

export type Step = Omit<ProgressFact, "line"> & { at: string; text: string };

export function stallJudge({ start, windowMs = WINDOW_MS }: { start: number; windowMs?: number }) {
  let last = start;
  let activity = "";
  // The shell commands seen in this generation, by fingerprint: the same command with the same result again shows nothing new.
  const seen = new Set<string>();
  return {
    /** Feeds a generation's facts; one before the latest seen moves nothing. */
    add(steps: Step[]) {
      for (const f of steps) {
        if (!f.step && !f.busy) continue;
        if (f.same !== undefined) {
          if (seen.has(f.same)) continue;
          seen.add(f.same);
        }
        const t = Date.parse(f.at);
        if (!Number.isFinite(t) || t < last) continue;
        last = t;
        if (f.step || !activity) activity = f.text;
      }
    },
    /** Why the run should stop, or undefined. */
    check(now: number): string | undefined {
      if (now - last <= windowMs) return undefined;
      return `no progress for ${Math.round(windowMs / 60_000)} min; last activity: ${activity || "none"}`;
    },
  };
}

// A job that stops making progress is stopped, one that waits on CI is not (dispatch's follow loop, loop.ts). Read from the
// kernel's view of the job (`progress.steps`: every tool call, the engine's own words for it), so every engine is judged
// alike: no edit, commit or code run (tests, evals, scripts, builds) for the window, or the same read of a file READS times
// with no edit or run between, stops the job; a read of another range or another search shows something new and doesn't
// count. Time spent sleeping or watching CI doesn't count toward the window. The kernel keeps only the job's hard deadline.

export const WINDOW_MS = 35 * 60_000;
const READS = 20;

const COMMAND = /^(?:Running|Bash|bash|shell)\b/;
const EDIT = /^(?:Editing|Edit|Write|MultiEdit|NotebookEdit|edit|write|multiedit|patch|apply_patch)\b|\bapply_patch\b|\bsed\s+-i|\bgit\s+apply\b|\bperl\s+-pi|\btee\b|<<-?\s*['"]?\w+|(?<![\d&<>=-])>{1,2}\s*(?!&|\/dev\/null)[\w./~-]+/;
const COMMIT = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push)\b/;
const START = String.raw`(?:^(?:Running|Bash|bash|shell)\s+|[;&|(]\s*)(?:(?:\w+=\S+|timeout\s+\S+|time|sudo|env|\S*\/tmo\s+\d+)\s+)*`; // a command's first word: after the step's verb or a shell separator
const RUN = new RegExp(START + String.raw`(?:(?:node|bun|bunx|npx|npm|pnpm|yarn|deno|python3?|pytest|vitest|jest|tsc|make|cargo|go\s+(?:test|build|vet|run)|(?:bash|sh)\s+\S+\.sh|[\w./~-]*\/[\w.-]+\.sh)(?:\s|$))`);
const WAIT = /\bsleep\s+\d|--watch\b|\baidenhq[- ]wait\b/;

export interface Step { at: string; text: string }

export function progressTracker({ start = Date.now(), windowMs = WINDOW_MS }: { start?: number; windowMs?: number } = {}) {
  let last = start; // the last edit, commit or test run
  let waited = 0; // waiting since then
  let waitFrom: number | undefined; // a wait the job is in
  let activity = "";
  let seenAt = 0;
  const seenSame = new Set<string>();
  const reads = new Map<string, number>(); // how often each identical read step repeated

  const endWait = (t: number) => {
    if (waitFrom === undefined) return;
    waited += t - waitFrom;
    waitFrom = undefined;
  };

  return {
    /** Feed the steps of a progress event (the whole recent list each time: the ones already seen are skipped). */
    add(steps: Step[] = []) {
      for (const { at, text } of steps) {
        const t = Date.parse(at) || Date.now();
        if (t < seenAt || (t === seenAt && seenSame.has(text))) continue;
        if (t > seenAt) seenSame.clear();
        seenAt = t;
        seenSame.add(text);
        endWait(t);
        activity = text;
        const cmd = COMMAND.test(text);
        if (cmd && WAIT.test(text)) {
          waitFrom = t;
          continue;
        }
        const edit = EDIT.test(cmd ? text : text.split(/[:\s]/)[0] ?? "");
        if (edit || (cmd && (COMMIT.test(text) || RUN.test(text)))) {
          last = t;
          waited = 0;
          reads.clear();
        } else reads.set(text, (reads.get(text) ?? 0) + 1);
      }
    },
    /** Why the job should stop, or undefined. */
    check(now = Date.now()): string | undefined {
      const idle = now - last - waited - (waitFrom === undefined ? 0 : now - waitFrom);
      const lastly = `last activity: ${activity || "none"}`;
      if (idle > windowMs) return `no progress for ${Math.round(windowMs / 60_000)} min; ${lastly}`;
      for (const [read, n] of reads) if (n >= READS) return `the same read repeated ${n} times with no edit or run (${read.slice(0, 120)}); ${lastly}`;
    },
  };
}

// A job that stops making progress is stopped, one that waits on CI is not (dispatch's follow loop, loop.ts). Read from the
// kernel's view of the job (`progress.steps`: every tool call, the engine's own words for it), so every engine is judged
// alike: no edit, commit or code run (tests, evals, scripts, builds) for the window, or the same read of a file READS times
// with no edit or run between, stops the job; a read of another range or another search shows something new and doesn't
// count. A status poll (`gh run view`, `gh pr checks`) shows the job waiting on CI, so it is neither: it never stops a job.
// Time spent sleeping or watching CI doesn't count toward the window. The kernel keeps only the job's hard deadline.

export const WINDOW_MS = 35 * 60_000;
const READS = 20;

const COMMAND = /^(?:Running|Bash|bash|shell)\b/;
const EDIT = /^(?:Editing|Edit|Write|MultiEdit|NotebookEdit|edit|write|multiedit|patch|apply_patch)\b|\bapply_patch\b|\bsed\s+-i|\bgit\s+apply\b|\bperl\s+-pi|\btee\b|<<-?\s*['"]?\w+|(?<![\d&<>=-])>{1,2}\s*(?!&|\/dev\/null)[\w./~-]+/;
const COMMIT = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push)\b/;
// A run is the command's own executable, never a runtime name in an argument (`rg -n 'run node locally'`): the first word
// of each shell segment, after the wrappers a runner hides behind (`uv run`, `poetry run`, `nohup`, `nice`, `xargs`,
// `exec`, `timeout 120`, `FOO=1`, `bash -c "npm test"`).
const RUNNER = /^(?:(?:node|bun|bunx|npx|npm|pnpm|yarn|deno|python3?|pytest|vitest|jest|tsc|make|cargo)(?:\s|$)|go\s+(?:test|build|vet|run)(?:\s|$)|(?:bash|sh)\s+\S+\.sh(?:\s|$)|[\w./~-]*\/[\w.-]+\.sh(?:\s|$))/;
// A status read shows what CI is doing, not new information: it counts as neither a read nor a run, so polling beside
// `sleep` never trips the repeat counter (the header says a job waiting on CI is not stopped).
const POLL = /^(?:gh\s+(?:(?:-[A-Za-z]+\s+\S+|--\S+(?:=\S+)?)\s+)*(?:run\s+(?:view|list)|pr\s+(?:view|checks?|status|list)|issue\s+(?:view|list)|workflow\s+(?:view|list)|api(?:\s|$))|aidenhq(?:-wait)?\s+(?:ship|task|tasks|fleet|apply|review|merge|publish)(?:\s|$))/;
const WAIT = /\bsleep\s+\d|--watch\b|\baidenhq[- ]wait\b|\bgh\s+event\s+listen\b|\bgh\s+run\s+watch\b/;

const WRAPPERS = new Set(["timeout", "time", "sudo", "env", "nohup", "nice", "xargs", "exec", "uv", "poetry", "pipenv", "bash", "sh", "command", "unbuffer", "stdbuf"]);
/** The flags of a wrapper that consume the next word, so a wrapper's own argument is not mistaken for its command. */
const VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-p", "-U", "-C", "-r", "-t", "-T", "-h", "-D", "-R", "-a"]),
  nice: new Set(["-n"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir"]),
  xargs: new Set(["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "-J"]),
  time: new Set(["-f", "-o"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
};

/** The command text of a shell step: the engine's words for it minus the step's verb. */
const commandText = (text: string) => text.replace(/^(?:Running|Bash|bash|shell)\b\s*:?\s*/, "");

/** Split a shell line on its separators, leaving quoted operators (`'a && b'`) inside one segment. */
function segments(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { cur += ch; if (ch === quote) quote = undefined; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "&" || ch === "|" || ch === ";" || ch === "(" || ch === ")" || ch === "\n") {
      out.push(cur);
      cur = "";
      const pair = (ch === "&" && text[i + 1] === "&") || (ch === "|" && text[i + 1] === "|");
      if (pair) i++;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const unquote = (s: string) => s.replace(/^(['"])([\s\S]*)\1$/, "$2");

/** What one segment executes first: the first word after assignments and the wrapper that launches it. */
function executed(segment: string): string {
  let rest = segment.trim();
  for (;;) {
    const m = /^(\S+)\s*([\s\S]*)$/.exec(rest);
    if (!m) return "";
    const word = m[1];
    rest = m[2].trim();
    if (/^[A-Za-z_]\w*=/.test(word)) continue; // FOO=1 node x
    if (!WRAPPERS.has(word)) return rest ? `${word} ${rest}` : word;
    const valueFlags = VALUE_FLAGS[word] ?? new Set<string>();
    let skipValue = false;
    for (;;) {
      const n = /^(\S+)\s*([\s\S]*)$/.exec(rest);
      if (!n) return "";
      const arg = n[1];
      if (skipValue) { skipValue = false; rest = n[2].trim(); continue; }
      if (arg === "run") { rest = n[2].trim(); break; } // uv run pytest
      if (arg === "-c") return unquote(n[2].trim()); // bash -c "npm test": a program of its own
      if (arg.startsWith("-")) { rest = n[2].trim(); if (valueFlags.has(arg)) skipValue = true; continue; }
      if (/^\d+[smhd]?$/.test(arg)) { rest = n[2].trim(); continue; } // timeout 120
      break;
    }
  }
}

/** Each segment's first executed command word, with a `-c` program split into its own segments. */
function executes(text: string): string[] {
  return segments(commandText(text)).flatMap((segment) => {
    const first = executed(segment);
    return first ? [first, ...segments(first).slice(1).map(executed).filter(Boolean)] : [];
  });
}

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
        const ran = executes(text).some((s) => RUNNER.test(s));
        if (edit || (cmd && (COMMIT.test(text) || ran))) {
          last = t;
          waited = 0;
          reads.clear();
        } else if (!(cmd && executes(text).some((s) => POLL.test(s)))) {
          reads.set(text, (reads.get(text) ?? 0) + 1);
        }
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

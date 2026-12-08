// An agent box that stops making progress is stopped (legacy dispatch's progress judge, modules/dispatch/service/src/progress.ts,
// same thresholds and rules; ADR 0024): no edit, commit or code run (tests, evals, scripts, builds) for the window, or the same
// read repeated READS times with no edit or run between, stops the run; a read of another range or another search shows
// something new and doesn't count. A status poll (`gh run view`, `gh pr checks`) shows the run waiting on CI, so it is neither.
// Time spent sleeping or watching CI doesn't count toward the window. It judges the harness's own steps (`Running <command>`,
// `Editing <paths>`, `<server> · <tool>`), the words legacy's engines gave them; the box's hard deadline is the kernel's.

export const WINDOW_MS = 35 * 60_000;
const READS = 20;
const READS_KEPT = 500;

const COMMAND = /^(?:Running|Bash|bash|shell)\b/;
const EDIT = /^(?:Editing|Edit|Write|MultiEdit|NotebookEdit|edit|write|multiedit|patch|apply_patch)\b|\bapply_patch\b|\bsed\s+-i|\bgit\s+apply\b|\bperl\s+-pi|\btee\b|<<-?\s*['"]?\w+|(?<![\d&<>=-])>{1,2}\s*(?!&|\/dev\/null)[\w./~-]+/;
const COMMIT = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push)\b/;
// A run is the command's own executable, never a runtime name in an argument (`rg -n 'run node locally'`): the first word of each
// shell segment, after the wrappers a runner hides behind (`uv run`, `nohup`, `xargs`, `exec`, `timeout 120`, `FOO=1`, `bash -c "npm test"`).
const RUNNER = /^(?:(?:node|bun|bunx|npx|npm|pnpm|yarn|deno|python3?|pytest|vitest|jest|tsc|make|cargo)(?:\s|$)|go\s+(?:test|build|vet|run)(?:\s|$)|[\w./~-]*[\w.-]+\.sh(?:\s|$))/;
// A status read shows what CI is doing, not new information: it counts as neither a read nor a run.
const POLL = /^(?:gh\s+(?:(?:-[A-Za-z]+\s+\S+|--\S+(?:=\S+)?)\s+)*(?:run\s+(?:view|list)|pr\s+(?:view|checks?|status|list)|issue\s+(?:view|list)|workflow\s+(?:view|list)|api(?:\s|$))|aidenhq(?:-wait)?\s+(?:ship|task|tasks|fleet|apply|review|merge|publish)(?:\s|$))/;
const WAIT = /\bsleep\s+\d|--watch\b|\baidenhq[- ]wait\b|\bgh\s+event\s+listen\b|\bgh\s+run\s+watch\b/;

const WRAPPERS = new Set(["timeout", "time", "sudo", "env", "nohup", "nice", "xargs", "exec", "uv", "poetry", "pipenv", "bash", "sh", "zsh", "dash", "command", "unbuffer", "stdbuf"]);
// Codex runs a command as `/bin/bash -lc "<command>"`: the shell by its path, and `-c` joined to other flags.
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** The flags of a wrapper that consume the next word, so a wrapper's own argument is not mistaken for its command. */
const VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-p", "-U", "-C", "-r", "-t", "-T", "-h", "-D", "-R", "-a"]),
  nice: new Set(["-n"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir"]),
  xargs: new Set(["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "-J"]),
  time: new Set(["-f", "-o"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
};

/** The command text of a shell step: the harness's words for it minus the step's verb. */
const commandText = (text: string) => text.replace(/^(?:Running|Bash|bash|shell)\b\s*:?\s*/, "");

/** Splits a shell line on its separators, leaving quoted operators (`'a && b'`) inside one segment. */
function segments(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote) {
      cur += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "&" || ch === "|" || ch === ";" || ch === "(" || ch === ")" || ch === "\n") {
      out.push(cur);
      cur = "";
      const next = text.charAt(i + 1);
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) i++;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

// A step's words are clipped, so the closing quote may be gone: the program still starts after the opening one.
const unquote = (s: string) => {
  const m = /^(['"])([\s\S]*)$/.exec(s);
  return m?.[2] === undefined ? s : m[2].endsWith(m[1] ?? "") ? m[2].slice(0, -1) : m[2];
};
const WORD = /^(\S+)\s*([\s\S]*)$/;

/** What one segment executes first: the first word after assignments and the wrapper that launches it. */
function executed(segment: string): string {
  let rest = segment.trim();
  for (;;) {
    const m = WORD.exec(rest);
    const word = m?.[1];
    if (!m || !word) return "";
    rest = (m[2] ?? "").trim();
    if (/^[A-Za-z_]\w*=/.test(word)) continue; // FOO=1 node x
    const name = word.replace(/^.*\//, "");
    if (!WRAPPERS.has(name)) return rest ? `${word} ${rest}` : word;
    const valueFlags = VALUE_FLAGS[name] ?? new Set<string>();
    let skipValue = false;
    for (;;) {
      const n = WORD.exec(rest);
      const arg = n?.[1];
      if (!n || !arg) return "";
      const after = (n[2] ?? "").trim();
      if (skipValue) {
        skipValue = false;
        rest = after;
        continue;
      }
      if (arg === "run") {
        rest = after; // uv run pytest
        break;
      }
      if (arg === "-c" || (SHELLS.has(name) && /^-[A-Za-z]*c$/.test(arg))) return unquote(after); // bash -lc "npm test": a program of its own
      if (arg.startsWith("-")) {
        rest = after;
        if (valueFlags.has(arg)) skipValue = true;
        continue;
      }
      if (/^\d+[smhd]?$/.test(arg)) {
        rest = after; // timeout 120
        continue;
      }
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

export type Step = { at: string; text: string };

export function stallJudge({ start = Date.now(), windowMs = WINDOW_MS }: { start?: number; windowMs?: number } = {}) {
  let last = start; // the last edit, commit or test run
  let waited = 0; // waiting since then
  let waitFrom: number | undefined; // a wait the run is in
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
    /** Feeds steps in order; one already seen (the same time and words) is skipped. */
    add(steps: Step[]) {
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
        const edit = EDIT.test(cmd ? text : (text.split(/[:\s]/)[0] ?? ""));
        const ran = executes(text).some((s) => RUNNER.test(s));
        if (edit || (cmd && (COMMIT.test(text) || ran))) {
          last = t;
          waited = 0;
          reads.clear();
        } else if (!(cmd && executes(text).some((s) => POLL.test(s)))) {
          // Set again, so the cap below drops the read seen longest ago.
          const n = (reads.get(text) ?? 0) + 1;
          reads.delete(text);
          reads.set(text, n);
          // A box's own words are all there is to remember: only the latest distinct reads are kept.
          if (reads.size > READS_KEPT) {
            const oldest = reads.keys().next();
            if (!oldest.done) reads.delete(oldest.value);
          }
        }
      }
    },
    /** Why the run should stop, or undefined. */
    check(now = Date.now()): string | undefined {
      const idle = now - last - waited - (waitFrom === undefined ? 0 : now - waitFrom);
      const lastly = `last activity: ${activity || "none"}`;
      if (idle > windowMs) return `no progress for ${Math.round(windowMs / 60_000)} min; ${lastly}`;
      for (const [read, n] of reads) if (n >= READS) return `the same read repeated ${n} times with no edit or run (${read.slice(0, 120)}); ${lastly}`;
      return undefined;
    },
  };
}

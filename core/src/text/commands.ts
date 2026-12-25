// A person is never asked to run a root or shell command, and never gets a template with its blanks unfilled. One rule for what an
// agent sends to people (writes/record.ts) and for the owner-facing texts the updater and lifecycle write (their tests).

// A root or shell command line: `sudo ...` or `aidenhq-updater ...` at the start of a line or of an inline code span, after an
// optional prompt (`$`, `#`), bullet or quote; or `bash`/`sh` running a script path.
const COMMAND_LINE = /(?:^|`)[ \t]*(?:[-*>][ \t]+)?(?:[$#][ \t]+)?(?:(?:[A-Z_][A-Z0-9_]*=\S*[ \t]+)*(?:sudo|aidenhq-updater)[ \t]+[^\s`]|(?:bash|sh)[ \t]+\S*\/\S+)/m;
// A blank of a template left unfilled: `<host-user>`, `<release>` is too common in prose to catch, so a blank has a `-`/`_` or is capitalised.
// Slack's tokens (`<@U1>`, `<#C1>`, `<!here>`, `<https://x|y>`, `<mailto:a@b>`) never start with a letter followed by only name characters.
const PLACEHOLDER = /<(?:[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|your[ -][a-z -]{1,30}|insert [a-z -]{1,30})>/;
// An instruction in prose: `run sudo reboot`, `execute bash ./x.sh`, `type aidenhq-updater update`.
const INSTRUCTED = /(?<!\b(?:not|never|n't|avoid) )\b(?:run|execute|type|paste|enter)\b[^.\n]{0,40}\b(?:(?:sudo|aidenhq-updater)[ \t]+[^\s`]|(?:bash|sh)[ \t]+[~./]\S*)/i;

/** Why `text` may not be said to a person, or null: it tells them to run a root/shell command (in a code fence too), or leaves a
 *  `<placeholder>` unfilled. */
export function toPersonProblem(text: string): string | null {
  const ph = PLACEHOLDER.exec(text);
  if (ph) return `it contains the unfilled placeholder ${ph[0]}: fill it in, or say what is needed in words`;
  const cmd = COMMAND_LINE.exec(text) ?? INSTRUCTED.exec(text);
  if (cmd) return "it tells the reader to run a root or shell command: describe the condition and what you did about it, never a command (the product resolves host work itself)";
  return null;
}

/** The first of a notice's named, owner-visible texts that may not be said to a person, labelled with where it sits and why. */
export function firstPersonProblem(fields: readonly [label: string, text: string | undefined][]): string | null {
  for (const [label, text] of fields) {
    if (text === undefined) continue;
    const problem = toPersonProblem(text);
    if (problem) return `${label} may not go out as written: ${problem}`;
  }
  return null;
}

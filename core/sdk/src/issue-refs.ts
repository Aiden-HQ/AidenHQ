/** The issues of `repo` a text closes by GitHub's own closing keywords (`Fixes`, `closes:`, with an optional `owner/name` before the number); another repository's are not this repo's. */
export function closedIssues(text: string, repo: string): number[] {
  const found = new Set<number>();
  for (const m of text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d{1,10})\b/gi)) {
    if (m[1] === undefined || m[1].toLowerCase() === repo.toLowerCase()) found.add(Number(m[2]));
  }
  return [...found];
}

/** The GitHub issues (or PRs) a text names with their repository, as `owner/name#n` in lower case: an `/issues/n` or `/pull/n` address, or `owner/name#n`. */
export function issueRefs(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?<![\w.-])github\.com\/([\w.-]{1,100}\/[\w.-]{1,100})\/(?:issues|pull)\/(\d{1,10})\b/gi)) found.add(`${m[1]}#${m[2]}`.toLowerCase());
  for (const m of text.matchAll(/(?<![\w./-])([\w.-]{1,100}\/[\w.-]{1,100})#(\d{1,10})\b/g)) found.add(`${m[1]}#${m[2]}`.toLowerCase());
  return [...found];
}

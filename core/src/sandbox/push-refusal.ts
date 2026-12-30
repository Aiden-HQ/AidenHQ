// GitHub's own words for a refused push, and whether they name a repository rule an agent push cannot pass.
export type PushRule = "signed_commits" | "repository_rule";

const SIGNATURES = /verified signatures|signed commits|required_signatures/i;
const RULE = /GH01[36]|Repository rule violations|protected branch|push protection|push cannot contain secrets/i;

export function pushRule(said: string): PushRule | undefined {
  if (SIGNATURES.test(said)) return "signed_commits";
  if (RULE.test(said)) return "repository_rule";
  return undefined;
}

/** Keep GitHub's diagnostic, dropping remote prefixes, docs links and boilerplate before cutting the actionable tail. */
export function pushReason(said: string): string {
  const text = said.trim();
  if (!text) return "";
  const lines = text
    .split("\n")
    .map((line) => line.replace(/^remote:\s?/, "").trimEnd())
    .filter((line) => /[\p{L}\p{N}]/u.test(line) && !/\bhttps?:\/\//i.test(line) && !/learn how to resolve a blocked push/i.test(line));
  if (!lines.length) return text;
  const key = lines.filter((line) => pushRule(line) !== undefined);
  const head = key[0] ?? lines[0] ?? "";
  const rest = lines.filter((line) => line !== head && !key.includes(line));
  const kept = [head, ...key.filter((line) => line !== head), ...rest].join("\n");
  if (kept.length <= 900) return kept;
  return `${kept.slice(0, 370).trimEnd()}\n…\n${kept.slice(-500).trimStart()}`;
}

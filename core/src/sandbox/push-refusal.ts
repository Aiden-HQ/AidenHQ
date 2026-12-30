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
    .map((line) => {
      const raw = line.replace(/^remote:\s?/, "").trimEnd();
      const rule = pushRule(raw) !== undefined;
      const shown = raw.replace(/\s*\(?https?:\/\/[^\s)]+\)?/gi, "").trimEnd();
      const display = shown || (rule ? raw : "");
      return { display, rule, keep: display !== "" && /[\p{L}\p{N}]/u.test(display) && (rule || !/learn how to resolve a blocked push/i.test(display)) };
    })
    .filter((line) => line.keep);
  if (!lines.length) return text;
  const key = lines.filter((line) => line.rule);
  const head = key[0] ?? lines[0];
  if (!head) return text;
  const rest = lines.filter((line) => line !== head && !line.rule);
  const kept = [head, ...key.filter((line) => line !== head), ...rest].map((line) => line.display).join("\n");
  if (kept.length <= 900) return kept;
  return `${kept.slice(0, 370).trimEnd()}\n…\n${kept.slice(-500).trimStart()}`;
}

// The AI tools a commit message or PR body names: one list, one detector (src_github `commits.ai_tools`, `pr_stats.ai_tools`).
// A marker is a `Co-authored-by:` trailer whose name or email is an AI, or a "Generated with X" / "via X" line naming one. Sorted, unique; [] when none.
const AI_TOOLS: [tool: string, re: RegExp][] = [
  ["claude", /claude|anthropic/i],
  ["copilot", /copilot/i],
  ["codex", /codex|openai|chatgpt/i],
  ["cursor", /\bcursor\b|cursoragent/i],
  ["gemini", /\bgemini\b/i],
  ["devin", /devin-ai|devin\.ai|\bdevin ai\b/i],
  ["aider", /\baider\b/i],
];
const TRAILER = /^\s*co-authored-by:\s*(.+)$/gim;
// The tool must follow the phrase directly (a vendor name may come first): "via the cursor keys" names none.
const NAMED = /\b(?:(?:generated|written|created|assisted)\s+(?:with|by)|via)\s+\[?((?:(?:github|google|openai|anthropic)\s+)?(?:claude|copilot|codex|chatgpt|cursor|gemini|devin|aider)\b)/gi;

export function aiTools(text: string | null | undefined): string[] {
  const found = new Set<string>();
  const scan = (s: string) => { for (const [tool, re] of AI_TOOLS) if (re.test(s)) found.add(tool); };
  for (const m of (text ?? "").matchAll(TRAILER)) scan(m[1]!);
  for (const m of (text ?? "").matchAll(NAMED)) scan(m[1]!);
  return [...found].sort();
}

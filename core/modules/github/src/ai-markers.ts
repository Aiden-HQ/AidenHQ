// The AI tools a commit message or PR body names: one list, one detector (src_github `commits.ai_tools`, `pr_stats.ai_tools`;
// legacy github-mcp ai-markers.ts at df9722227, unchanged).
// A marker is a `Co-authored-by:` trailer whose name or email identifies an AI product, or a "Generated with X" / "via X" line naming one. Sorted, unique; [] when none.
// `trailer` is deliberately specific (a person called Claude or Devin is not an AI); `named` is the plain name after an explicit "Generated with" / "via".
const AI_TOOLS: { tool: string; named: string; trailer: RegExp }[] = [
  { tool: "claude", named: "claude", trailer: /anthropic|claude[ -](?:code|opus|sonnet|haiku|\d)/i },
  { tool: "copilot", named: "copilot", trailer: /copilot/i },
  { tool: "codex", named: "codex|chatgpt", trailer: /codex|openai|chatgpt/i },
  { tool: "cursor", named: "cursor", trailer: /cursoragent|cursor agent|cursor\.(?:com|sh)/i },
  { tool: "gemini", named: "gemini", trailer: /gemini[ -](?:code|cli|assist)|google-gemini/i },
  { tool: "devin", named: "devin", trailer: /devin-ai|devin\.ai|\bdevin ai\b/i },
  { tool: "aider", named: "aider", trailer: /aider\.chat|\baider \(/i },
];
const TRAILER = /^\s*co-authored-by:\s*(.+)$/gim;
// The tool must follow the phrase directly (a vendor name may come first): "via the cursor keys" names none.
const NAMED = new RegExp(String.raw`\b(?:(?:generated|written|created|assisted)\s+(?:with|by)|via)\s+\[?(?:(?:github|google|openai|anthropic)\s+)?(${AI_TOOLS.map((t) => t.named).join("|")})\b`, "gi");

export function aiTools(text: string | null | undefined): string[] {
  const found = new Set<string>();
  for (const m of (text ?? "").matchAll(TRAILER)) for (const t of AI_TOOLS) if (t.trailer.test(m[1] ?? "")) found.add(t.tool);
  for (const m of (text ?? "").matchAll(NAMED)) {
    const hit = AI_TOOLS.find((t) => new RegExp(`^(?:${t.named})$`, "i").test(m[1] ?? ""));
    if (hit) found.add(hit.tool);
  }
  return [...found].sort();
}

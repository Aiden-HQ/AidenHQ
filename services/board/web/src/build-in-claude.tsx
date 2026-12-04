import { useState, type ReactNode } from "react";
import { api } from "./api";
import { Banner, Button } from "./ui";
import "./build-in-claude.css";

// Build in Claude (docs/design/build-in-claude.md): copies a short prompt the owner pastes into Claude Code or Codex. The template is
// the product's (modules/apps-platform/prompts/build-in-claude.md, served by /api/build/prompt); this fills it with what the owner typed,
// the connect commands (the ones Settings, Connect your Claude shows) and the kind. The guide itself is served by the MCP's build_guide.

export const claudeCodeConnect = (origin: string) => `claude mcp add -s user --transport http aidenhq ${origin}/mcp`;
export const codexConnect = (origin: string) => `codex mcp add aidenhq --url ${origin}/mcp`;

/** The template with its brackets filled. The owner's text goes in last and with its closing fence line made harmless, so it can't end its own fence or fill another bracket. */
export function buildPrompt(template: string, o: { kind: "app" | "teammate"; description: string; origin: string; existing?: string }): string {
  const connect = `   Claude Code: ${claudeCodeConnect(o.origin)}, then /mcp, choose aidenhq, Authenticate.\n   Codex CLI: ${codexConnect(o.origin)}`;
  const words = o.description.trim().slice(0, 4000).replaceAll(">>>", "> > >");
  // An existing app is named apart from the owner's editable words, so editing them never turns the request into a new build.
  const existing = o.existing ? `This is about my existing ${o.kind}, named \`${o.existing.replace(/[^a-z0-9-]/g, "")}\`: look it up (\`apps\`), improve it; don't build a new one.\n\n` : "";
  return template.replaceAll("{{existing}}", existing).replaceAll("{{kind}}", o.kind).replaceAll("{{connect}}", connect).replace("{{description}}", () => words);
}

/** Builds the prompt from what the owner typed (may be empty) and copies it; `panel` shows the three steps, with the prompt to copy by hand when the browser won't. */
export function useBuildInClaude(kind: "app" | "teammate") {
  const [done, setDone] = useState<{ text: string; copied: boolean } | null>(null);
  const [error, setError] = useState("");
  async function start(description = "", existing?: string) {
    setError("");
    try {
      const { template } = await api.buildPrompt();
      const text = buildPrompt(template, { kind, description, origin: location.origin, existing });
      const copied = (await navigator.clipboard?.writeText(text).then(() => true, () => false)) ?? false;
      setDone({ text, copied });
    } catch (e) {
      setError(`Couldn't prepare the prompt: ${(e as Error).message}`);
    }
  }
  const lands = kind === "app" ? "Claude posts its plan and each step here; the app shows on this page." : "Claude posts its plan and each step; the teammate shows on Team.";
  const panel: ReactNode = error ? (
    <Banner tone="danger">{error}</Banner>
  ) : done ? (
    <section className="bic-steps" aria-label="Build it in Claude Code">
      <div className="bic-head">
        <b>{done.copied ? "Prompt copied" : "Copy the prompt"}</b>
        <Button variant="quiet" size="sm" onClick={() => setDone(null)}>Done</Button>
      </div>
      <ol>
        <li>
          <b>Connect AidenHQ once.</b> In Claude Code run <code>{claudeCodeConnect(location.origin)}</code>, then /mcp, choose aidenhq and Authenticate.
        </li>
        <li>
          <b>Paste the prompt</b> into Claude Code{done.copied ? "; it's on your clipboard." : ":"}
          {!done.copied && <textarea className="bic-text" readOnly rows={6} value={done.text} onFocus={(e) => e.currentTarget.select()} aria-label="The prompt to paste" />}
        </li>
        <li>
          <b>It lands here.</b> {lands}
        </li>
      </ol>
    </section>
  ) : null;
  return { start, panel };
}

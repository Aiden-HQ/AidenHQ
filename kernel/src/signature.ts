// The agent signature (setting agent_signature): every message an agent sends to people ends with it, appended here in code
// before the write is filed, so the card and the reviewer read exactly what goes out. A connection names its sending tools'
// text argument (module.yaml `tools.signed`), a write kind its own (`signs`); summon.ts signs every conversation reply.
// Only an agent's call (identity kind `run`) is signed: the owner's own calls never come this way.

export const DEFAULT_SIGNATURE = "Sent by {agent} from [AidenHQ](https://aidenhq.ai)";
/** Text as a person reads it: markdown and Slack links down to their labels, whitespace folded (an echo comes back in the source's own markup). */
export const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1").replace(/<[^|>\s]+\|([^>]*)>/g, "$1").replace(/\s+/g, " ").trim();
export const signatureOf = (template: string, agent: string) => template.replaceAll("{agent}", agent);
/** The text's last line, raw: a signature has to end the text outside any quotation. */
const lastLine = (t: string) => t.slice(t.lastIndexOf("\n") + 1);
/** Whether the text opens a `<blockquote>` it hasn't closed: words from then on are a quotation. */
const openQuote = (text: string) => (text.match(/<blockquote\b/gi)?.length ?? 0) > (text.match(/<\/blockquote>/gi)?.length ?? 0);
/** Whether `text` ends with `sig` as its own closing paragraph: right after a blank line (or the start), on an unquoted line. A multi-paragraph template is the whole footer. */
const footer = (text: string, sig: string) => {
  const t = text.trimEnd();
  if (!sig || !t.endsWith(sig)) return false;
  const before = t.slice(0, t.length - sig.length);
  return (!before || before.endsWith("\n\n")) && !/^\s*>/.test(lastLine(t)) && !openQuote(before);
};
/** Whether text ends with the signature of one of `names` (markup stripped: an echo comes back in the source's own markup), and only when it is the text's own footer, never a quoted copy of an earlier signed message. */
export const endsSigned = (template: string, text: string, names: string[]) => names.some((n) => {
  if (!n) return false;
  const p = plain(text), sig = plain(signatureOf(template, n));
  // The echo may come in the source's own markup, so the match is on the plain text; the raw text still tells a quoted line from a footer.
  return p.endsWith(sig) && !/^\s*>/.test(lastLine(text.trimEnd())) && !openQuote(text);
});
/** `text` signed as `agent`: its signature on its own paragraph, once (text already ending with the whole footer, unquoted, stays as it is). */
export const signText = (template: string, agent: string, text: string) => {
  const sig = signatureOf(template, agent), t = text.trimEnd();
  return footer(t, sig) ? t : `${t}\n\n${sig}`;
};
/** Signs an agent's text from config/kernel/modules.json: its `signature` and the name the owner knows the agent by (its teammate name, else its key). */
export const signer = (modules: () => { signature?: string; teammates?: { key: string; name: string }[] }) => (agent: { key: string; name: string }, text: string) =>
  signText(modules().signature || DEFAULT_SIGNATURE, modules().teammates?.find((t) => t.key === agent.key)?.name || agent.name || agent.key, text);

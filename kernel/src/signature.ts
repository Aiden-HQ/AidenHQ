// The agent signature (setting agent_signature): every message an agent sends to people ends with it, appended here in code
// before the write is filed, so the card and the reviewer read exactly what goes out. A connection names its sending tools'
// text argument (module.yaml `tools.signed`), a write kind its own (`signs`); summon.ts signs every conversation reply.
// Only an agent's call (identity kind `run`) is signed: the owner's own calls never come this way.

export const DEFAULT_SIGNATURE = "Sent by {agent} from [AidenHQ](https://aidenhq.ai)";
/** Text as a person reads it: markdown and Slack links down to their labels, whitespace folded (an echo comes back in the source's own markup). */
export const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1").replace(/<[^|>\s]+\|([^>]*)>/g, "$1").replace(/\s+/g, " ").trim();
export const signatureOf = (template: string, agent: string) => template.replaceAll("{agent}", agent);
/** The text's last paragraph, whole: a signature has to be its own closing paragraph, never the tail of a quoted or continued line. */
const lastParagraph = (text: string) => { const t = text.trimEnd(), i = t.lastIndexOf("\n\n"); return t.slice(i < 0 ? 0 : i + 2); };
/** Whether that paragraph is quoted (`> …`, or inside an `<blockquote>`): its words are someone else's, so a signature in it is theirs. */
const quoted = (paragraph: string, before: string) => paragraph.split(/\r?\n/).some((l) => /^\s*>/.test(l)) || (before.match(/<blockquote\b/gi)?.length ?? 0) > (before.match(/<\/blockquote>/gi)?.length ?? 0);
/** Whether text ends with the signature of one of `names` (markup stripped: an echo comes back in the source's own markup), as its own unquoted closing paragraph. */
export const endsSigned = (template: string, text: string, names: string[]) => {
  const para = lastParagraph(text), before = text.trimEnd().slice(0, Math.max(text.trimEnd().length - para.length, 0)), p = plain(para);
  return names.some((n) => n && p.endsWith(plain(signatureOf(template, n))) && !quoted(para, before));
};
/** `text` signed as `agent`: its signature on its own paragraph, once (text already ending with it as its own unquoted closing paragraph stays as it is). */
export const signText = (template: string, agent: string, text: string) => {
  const sig = signatureOf(template, agent), t = text.trimEnd();
  // Already signed only when the signature opens its own unquoted closing paragraph: a quoted copy of an earlier signed message is not this text's footer.
  const para = lastParagraph(t);
  return para === sig && !quoted(para, t.slice(0, Math.max(t.length - para.length, 0))) ? t : `${t}\n\n${sig}`;
};
/** Signs an agent's text from config/kernel/modules.json: its `signature` and the name the owner knows the agent by (its teammate name, else its key). */
export const signer = (modules: () => { signature?: string; teammates?: { key: string; name: string }[] }) => (agent: { key: string; name: string }, text: string) =>
  signText(modules().signature || DEFAULT_SIGNATURE, modules().teammates?.find((t) => t.key === agent.key)?.name || agent.name || agent.key, text);

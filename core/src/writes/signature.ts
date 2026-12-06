// Every message an agent sends to people ends with its signature, appended here in code before the write is recorded, so
// the reviewer, the owner's decision and the vendor all see exactly what goes out.

export const DEFAULT_SIGNATURE = "Sent by {agent} from [AidenHQ](https://aidenhq.ai)";
const signatureOf = (template: string, agent: string) => template.replaceAll("{agent}", agent);
const lastLine = (t: string) => t.slice(t.lastIndexOf("\n") + 1);
// Words after an unclosed `<blockquote>` are a quotation, so a signature there is not the text's own.
const openQuote = (text: string) => (text.match(/<blockquote\b/gi)?.length ?? 0) > (text.match(/<\/blockquote>/gi)?.length ?? 0);
// Whether `text` already ends with `sig` as its own closing paragraph, unquoted.
const footer = (text: string, sig: string) => {
  const t = text.trimEnd();
  if (!sig || !t.endsWith(sig)) return false;
  const before = t.slice(0, t.length - sig.length);
  return (!before || before.endsWith("\n\n")) && !/^\s*>/.test(lastLine(t)) && !openQuote(before);
};

/** `text` signed as `agent`: its signature on its own paragraph, once. */
export const signText = (template: string, agent: string, text: string) => {
  const sig = signatureOf(template, agent);
  const t = text.trimEnd();
  return footer(t, sig) ? t : `${t}\n\n${sig}`;
};

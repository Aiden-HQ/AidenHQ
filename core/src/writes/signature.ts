// Every message an agent sends to people ends with its signature, appended here in code before the write is recorded, so
// the reviewer, the owner's decision and the vendor all see exactly what goes out.
import { endsSigned } from "@aidenhq/core-sdk";

export const DEFAULT_SIGNATURE = "Sent by {agent} from [AidenHQ](https://aidenhq.ai)";
// The signer of a kernel-composed write (system or owner origin).
export const SYSTEM_SIGNER = "AidenHQ";
/** The exact signature text `signer` closes a message with under `template`. */
export const agentSignature = (template: string, signer: string) => template.replaceAll("{agent}", signer);

/** `text` signed as `agent`: its signature on its own paragraph, once. */
export const signText = (template: string, agent: string, text: string) => {
  const sig = agentSignature(template, agent);
  const t = text.trimEnd();
  return endsSigned(sig, t) ? t : `${t}\n\n${sig}`;
};

// Text as a person reads it: markdown and Slack links down to their labels, whitespace folded (an echo comes back in the
// source's own markup).
const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1").replace(/<[^|>\s]+\|([^>]*)>/g, "$1").replace(/\s+/g, " ").trim();
const lastLine = (t: string) => t.slice(t.lastIndexOf("\n") + 1);

/** Whether `text` came back ending with the signature of one of `names`: as its own footer, or in the source's markup. */
export const echoSigned = (template: string, text: string, names: string[]) =>
  names.some((n) => {
    const sig = agentSignature(template, n);
    if (!n || !sig) return false;
    return endsSigned(sig, text) || (plain(text).endsWith(plain(sig)) && !/^\s*>/.test(lastLine(text.trimEnd())));
  });

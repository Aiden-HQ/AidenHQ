import { endsSigned } from "@aidenhq/core-sdk";

// Every message an agent sends to people ends with its signature, appended here in code before the write is recorded, so
// the reviewer, the owner's decision and the vendor all see exactly what goes out.

export const DEFAULT_SIGNATURE = "Sent by {agent} from [AidenHQ](https://aidenhq.ai)";
/** The signature line `template` gives `agent`. */
export const signatureOf = (template: string, agent: string) => template.replaceAll("{agent}", agent);

/** `text` signed as `agent`: its signature on its own paragraph, once. */
export const signText = (template: string, agent: string, text: string) => {
  const sig = signatureOf(template, agent);
  const t = text.trimEnd();
  return endsSigned(sig, t) ? t : `${t}\n\n${sig}`;
};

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

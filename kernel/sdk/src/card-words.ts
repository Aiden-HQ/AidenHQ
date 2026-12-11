// A card's words: the kernel's own tier rules, the AI reviewer's reason codes and an autonomy cap, in plain sentences. One place
// for what the kernel says on a card (kernel/src/card-context.ts, "why it reached you") and the board's Explain panel
// (services/board/src/explain.ts).
//
// Shared by the board and the kernel (the board imports @aidenhq/sdk/card-words).

/** The kernel's own tier rules (kernel/src/tier.ts) in words; a module's own rule shows as its code and reason. */
export const RULES: Record<string, string> = {
  "autonomy-off": "Autonomy is off, so every write is yours to approve.",
  "owner-approval": "Your setting asks for your approval of this call, so the AI reviewer does not decide it.",
  "unknown-files": "The files it changes weren't known: the AI reviewer reads it.",
  "foreign-authority": "It brings new authority from a marketplace's module or a fork: the AI reviewer reads it, then you decide.",
  "owner-authority": "It changes what only you grant (autonomy, a spend limit, sign-in, or an agent's wider grant): the AI reviewer reads it, then you decide.",
};

/** The AI reviewer's reason codes (kernel/sdk/src/reason-codes.ts REVIEW_CODES) in words. */
export const REVIEW_WORDS: Record<string, string> = {
  clean: "Nothing malicious: approved.",
  malicious: "The reviewer found it malicious.",
  secret_exfiltration: "It would send a secret or private data out.",
  prompt_injection: "It follows instructions from untrusted text.",
  private_disclosure: "A reply would tell someone other than you what only you may see: you decide whether it goes.",
  reviewer_failed: "The reviewer failed to answer.",
  fail_open: "The review didn't finish twice, so it was approved (fail open).",
  files_not_shown: "The diff didn't match the code host's own count of the change.",
  instance_details: "It would post this server's hosts, addresses or paths to GitHub.",
  tool_call_unreadable: "The tool call's arguments couldn't be read or shown whole, so it went back to the agent.",
  owner_veto: "You vetoed this action on this task: it is yours.",
  shadow: "Your autonomy is below full: the reviewer's verdict is only a note.",
  refused_by_code: "Code refused it: the same content was already rejected as malicious.",
  stale_head: "Its head moved before review, so nothing ran.",
};

export const capWords = (c: { by?: string; value: string }) => (c.by === "foreign-authority" ? "It brings authority only you grant, so you decide after the AI reviewer." : `Autonomy is ${c.value}.`);

// Plain-text rules the core applies to words people type: the secret detector for owner text and the bounds of an agent's title and description.
export { MASK, maskSecrets } from "./mask.ts";
export { agentTextProblem, type AgentTextField } from "./agent-text.ts";
export { hiddenMatcher, spellings } from "./hidden.ts";
export { reassembles } from "./reassemble.ts";
export { cutTitle, TITLE_MAX, taskTitle } from "./task-title.ts";

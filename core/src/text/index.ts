// Plain-text rules the core applies to words people type: the bounds of an agent's title and description.
export { agentTextProblem, type AgentTextField } from "./agent-text.ts";
export { hiddenMatcher, spellings } from "./hidden.ts";
export { boardLinks, clipMarkdown, outsideCode } from "./links.ts";
export { reassembles } from "./reassemble.ts";
export { cutTitle, taskTitle } from "./task-title.ts";
export { firstPersonProblem, toPersonProblem } from "./commands.ts";

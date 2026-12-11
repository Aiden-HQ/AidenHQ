// A comment a bridge posts with the owner's key on someone else's behalf (a colleague's Slack @mention, the owner's message for other agents only) carries this marker: it is never the owner's words to the task's agent. First-party modules and the board hold byte-identical copies (scripts/sync-shared.ts).
export const FOR_OTHERS = "<!-- aidenhq-for-others -->";

export const forOthers = (body: unknown) => String(body ?? "").includes(FOR_OTHERS);

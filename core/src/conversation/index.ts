// A source conversation's identity, shared by the router (which opens and finds claims by it) and the work layer (which
// keeps one chat per conversation): the connection, its resource (channel, chat), the thread's root, if any, and the entry
// point it came in by (the owner's account and an agent's bot in one channel are two conversations).
export const conversationKey = (connection: string, account: string, resource: string, thread?: string, entry?: unknown) =>
  `${connection}|${account}|${resource}|${thread ?? ""}${typeof entry === "string" && entry ? `|${entry}` : ""}`;

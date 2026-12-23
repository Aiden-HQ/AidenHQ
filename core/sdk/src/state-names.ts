// The one name of each state the owner sees, on the Board and in Telegram, Slack and push messages: one state, one word.
// Say what caused it in a detail line beside the word, never in a second word.

/** Anything waiting on the owner. */
export const NEEDS_YOU = "Needs you";
/** The owner waits on a person; its section is "You're waiting on". */
export const WAITING_ON_SOMEONE = "Waiting on someone";

/** An agent or one of its jobs. A `quiet` one says `QUIET_WHY` beside it. */
export const WORK_STATE = {
  working: "Working",
  queued: "Queued",
  /** Parked on something that is not the owner: a limit, another task. */
  waiting: "Waiting",
  ready: "Ready",
  paused: "Paused",
  quiet: "Quiet",
  failed: "Failed",
  blocked: "Blocked",
  stopped: "Stopped",
  done: "Done",
  dismissed: "Dismissed",
  notSetUp: "Not set up",
} as const;
export const QUIET_WHY = "Nothing will wake it";

export const CONNECTION_STATE = {
  connected: "Connected",
  needsReconnecting: "Needs reconnecting",
  needsFix: "Needs a fix",
  notAnswering: "Not answering",
  retrying: "Retrying",
  notConnected: "Not connected",
} as const;

/** An add-on (a module, as the Board calls it). */
export const ADDON_STATE = { on: "On", off: "Off", cantRun: "Can't run", updateAvailable: "Update available" } as const;

/** What a person gets from a module, in the board's words. `system`: a part AidenHQ runs on, listed under Settings, never in Add. */
export const BRINGS = ["agents", "repeats", "apps", "connections", "system"] as const;
export type Brings = (typeof BRINGS)[number];

/** A write (a send, a merge, a change). */
export const WRITE_STATE = {
  needsYou: NEEDS_YOU,
  checking: "Being checked",
  applying: "Applying",
  done: "Done",
  failed: "Failed",
  rejected: "Rejected",
  expired: "Expired",
  unconfirmed: "Unconfirmed",
  notRun: "Not run",
} as const;

export const CHAT_WORD = { archive: "Archive", archived: "Archived", unarchive: "Unarchive" } as const;

/** Get started's first job, asked in a chat: the Board sends it, and the kernel knows that chat by it. */
export const NEEDS_REPLY = "Show me which messages need my reply";

import { cap } from "./format";

// The words for a channel or a conversation's source (a module or connection id), where the Board names one.
// Only the ids whose name is not their capitalised self; the rest read as their module's name.
const NAMES: Record<string, string> = { "channel-push": "the phone app", whatsapp: "WhatsApp" };

/** A channel's name as a sentence has it ("the phone app"); an id the map lacks reads as its module's name. */
export const channelName = (id: string) => NAMES[id] ?? cap(id.replace(/^channel-/, ""));

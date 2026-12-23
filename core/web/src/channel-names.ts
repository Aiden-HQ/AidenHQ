import { cap } from "./format";

// The words for a channel or a conversation's source (a module or connection id), where the Board names one.
// Only the ids whose name is not their capitalised self; the rest read as their module's name.
const NAMES: Record<string, string> = { "channel-push": "the phone app", whatsapp: "WhatsApp", github: "GitHub" };

/** A channel's name as a sentence has it ("the phone app"); an id the map lacks reads as its module's name, so every Slack
 * connection is "Slack". `link` is what opens: Google's one connection holds mail and documents. */
export const channelName = (id: string, link?: string | null) => {
  if (id.startsWith("google")) return link?.includes("docs.google.com") ? "Google Docs" : "Gmail";
  return NAMES[id] ?? cap(id.replace(/^channel-/, "").replace(/_.*/, ""));
};

import { cap } from "./format";

// The words for a channel or a conversation's source (a module or connection id), where the Board names one.
// Only the ids whose name is not their capitalised self; the rest read as their module's name.
const NAMES: Record<string, string> = { "channel-push": "the phone app", whatsapp: "WhatsApp", github: "GitHub" };

// Google's one connection holds mail, documents and calendar: the address says which of them opens.
const GOOGLE = [["mail.google.com/", "Gmail"], ["docs.google.com/document/", "Google Docs"], ["docs.google.com/spreadsheets/", "Google Sheets"], ["docs.google.com/presentation/", "Google Slides"], ["drive.google.com/", "Google Drive"], ["calendar.google.com/", "Google Calendar"], ["www.google.com/calendar/", "Google Calendar"]] as const;

/** A channel's name as a sentence has it ("the phone app"); an id the map lacks reads as its module's name, and every Slack
 * or Telegram connection as the product. `link` is what a source link opens. */
export const channelName = (id: string, link?: string | null) => {
  if (id.startsWith("google")) return GOOGLE.find(([at]) => link?.startsWith(`https://${at}`))?.[1] ?? "Google";
  return NAMES[id] ?? cap(id.replace(/^channel-/, "").replace(/^(slack|telegram)_.*/, "$1").replace(/_/g, " "));
};

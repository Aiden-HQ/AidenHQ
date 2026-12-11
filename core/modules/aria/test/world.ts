// Loads the real Aria module beside stand-ins for the modules it names (google, board and the chief of staff), whose own
// ports land in their phases: each stand-in declares only what Aria's manifest reaches. Settings read the loaded modules'
// declarations through the runtime's registry port.
import { z } from "zod";
import type { ReviewHook } from "../../../src/writes/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, type Stub } from "../../../test/module-world.ts";
import { boardPart } from "../../../src/board/index.ts";

const READS = ["calendar_list_events", "calendar_search_events", "calendar_get_event", "calendar_find_occurrence", "calendar_find_times", "calendar_free_busy", "calendar_check_times", "drive_list_recent_files", "drive_list_meeting_documents", "drive_search_files", "drive_read_file", "gmail_search", "gmail_read_thread", "docs_read"];
const WRITES = ["gmail_draft", "gmail_send", "calendar_create_event", "calendar_update_event", "calendar_delete_event", "calendar_respond"];

// A calendar with one free hour: find_times offers it, create_event books it and answers what it booked.
const GOOGLE_MAIN = `export const booked = [];
const FREE = { start: "2026-12-08T15:00:00+04:00", end: "2026-12-08T15:30:00+04:00", timezone: "Asia/Dubai" };
const read = () => ({ events: [] });
export default { tools: { google_workspace: {
  ${READS.filter((t) => t !== "calendar_find_times").map((t) => `${t}: read,`).join(" ")}
  calendar_find_times: () => ({ slots: [FREE] }),
  calendar_create_event: (a) => ({ id: "evt-1", status: "confirmed", ...a }),
  gmail_send: (a) => ({ id: "msg-1", sent: a }),
  ${WRITES.filter((t) => t !== "calendar_create_event" && t !== "gmail_send").map((t) => `${t}: (a) => ({ ok: a }),`).join(" ")}
} } };`;

export const STUBS: Record<string, Stub> = {
  google: {
    manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    tools: { read: [${READS.join(", ")}], write: [], destructive: [${WRITES.join(", ")}] }
    sends:
      calendar_create_event: { signs: description }
      calendar_update_event: { signs: description }
      calendar_delete_event: { none: "cancelling sends Google's standard notice" }
      calendar_respond: { none: "an invite answer carries no text" }
      gmail_draft: { none: "a draft reaches no one" }
      gmail_send: { signs: body }
worker: { entry: src/main.ts }`,
    main: GOOGLE_MAIN,
    skills: ["calendar-changes", "gmail-writes"],
  },
  board: { manifest: "" },
  "chief-of-staff": CHIEF_OF_STAFF,
};

export async function ariaWorld(o: { review?: ReviewHook; board?: boolean } = {}): Promise<HostWorld> {
  const h = await moduleWorld({ module: "aria", stubs: STUBS, livenessMs: 30_000, ...(o.board ? { parts: { board: boardPart }, withBoard: { listen: { port: 0, hostname: "127.0.0.1" } } } : {}), review: o.review ?? (async () => ({ decision: "approve", reason: "test" })) });
  // Phase 5 registers the page namespace with its frame route; the page is called the way it will call it.
  if (!o.board) h.host.registerOpNamespace("page", z.string().min(1));
  return h;
}

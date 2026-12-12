import { defineModule, objectSchema } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import page from "./page.html" with { type: "text" };
import { KEYS } from "./settings.ts";
import { ariaTools, checkArgs, validate } from "./tools.ts";


const DECLARED = {
  aria: {
    aria_config: {
      description:
        "Aria's settings as the owner has them (working hours, stretch hours, blocking calendars, preferences, the nightly tidy-up prompt), their defaults, any problems, the owner's time zone, the owner's own organisation domain (their team) and the proposal Aria last saved from reading their calendar.",
      input_schema: objectSchema({}),
    },
    aria_propose: {
      description: "The owner's Aria page proposes a settings change, for the Board's Save to apply (nothing is saved here): { changes: { <setting>: <value> | null } }. No agent is granted it.",
      input_schema: objectSchema({ changes: { type: "object" } }, ["changes"]),
    },
    aria_configure: {
      description: `Change Aria's settings, in one settings change: { changes: { <setting>: <value> | null } }, null putting the default back. Settings: ${KEYS.join(", ")}. A map setting takes only the fields you name (the rest stay); a list inside it is replaced whole. The change must be valid whole, or nothing changes.`,
      input_schema: objectSchema({ changes: { type: "object" }, base: { type: "object", description: "set by Aria's check: the revision each value was computed from" } }, ["changes"]),
    },
    aria_suggest: {
      description:
        "Save what you learned from reading the owner's last four weeks of meetings, for their Aria page to propose (they correct it and save; nothing changes until then): { meetings: [{ start, end, all_day?: boolean }], calendars?: [id] }, every timed meeting of the four weeks (all-day entries are ignored, so keep Google's all_day flag). Instants are ISO with an offset or Z. Aria works out working hours per weekday and the blocking calendars; you never do that arithmetic.",
      input_schema: objectSchema(
        {
          meetings: { type: "array", maxItems: 2000, items: objectSchema({ start: { type: "string" }, end: { type: "string" }, all_day: { type: "boolean" } }, ["start", "end"]) },
          calendars: { type: "array", items: { type: "string" } },
        },
        ["meetings"],
      ),
    },
  },
};

export default defineModule({
  tools: { aria: ariaTools },
  hooks: { tools: () => DECLARED, args: checkArgs, validate },
  ops: {
    legacy_import: legacyImport,
    // `page:aria`, the Aria page as an MCP Apps resource (phase 5's frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "aria") throw new Error(`aria has no page ${rest}`);
      return { contents: [{ uri: "ui://aria/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
  },
});

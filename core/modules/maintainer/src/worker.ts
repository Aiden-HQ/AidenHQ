import { defineModule } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import page from "./page.html" with { type: "text" };
import { onGithub } from "./subscriber.ts";
import { FIELDS, maintainerConfig, maintainerConfigure } from "./tools.ts";

const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });

export default defineModule({
  tools: { maintainer: { maintainer_config: maintainerConfig, maintainer_configure: maintainerConfigure } },
  hooks: {
    tools: () => ({
      maintainer: {
        maintainer_config: { description: "What the Maintainer does on each repo in maintainer_repos: the entry as the instance sets it (`set`), what applies (`effective`: fixes, security fix PRs, triage, features, what each verdict does, no-reply and inactive-issue days, fix label, trusted roles, protected labels), and the defaults (`defaults`).", input_schema: obj({}) },
        maintainer_configure: {
          description: `Propose changes to the Maintainer's setup, as one typed settings change: { edits: { repos: { <repo>: { <field>: <value> | null } } } } (null puts a field back to its default; fields: ${FIELDS.join(", ")}), { add: [<owner/name>, …] } (lists new repos with the Maintainer's defaults), or { remove: <repo> or [<repo>, …] } (off the Maintainer only: Ship and code review keep their own lists). Only listed repos change. The owner saves the change from the Maintainer page.`,
          input_schema: obj({ edits: { type: "object" }, add: { type: "array", items: { type: "string" } }, remove: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] } }),
        },
      },
    }),
  },
  ops: {
    legacy_import: legacyImport,
    // `page:maintainer`, the board's page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "maintainer") throw new Error(`maintainer has no page ${rest}`);
      return { contents: [{ uri: "ui://maintainer/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    // `subscriber:maintainer.<handler>`, the handler the `subscribes` entry names.
    subscriber: (rest, input, ctx) => {
      if (rest !== "maintainer.on_github" && rest !== "on_github") throw new Error(`maintainer has no subscriber ${rest}`);
      return onGithub(input, ctx);
    },
  },
});

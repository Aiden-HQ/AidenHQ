import { defineModule } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import page from "./page.html" with { type: "text" };
import { onCore, onGithub, onOwn } from "./subscriber.ts";
import { FIELDS, maintainerBriefFix, maintainerConfig, maintainerConfigure } from "./tools.ts";

const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });

export default defineModule({
  tools: { maintainer: { maintainer_config: maintainerConfig, maintainer_configure: maintainerConfigure, maintainer_brief_fix: maintainerBriefFix } },
  hooks: {
    tools: () => ({
      maintainer: {
        maintainer_config: { description: "What the Maintainer does on each repo in maintainer_repos: the entry as the instance sets it (`set`), what applies (`effective`: fixes, security fix PRs, triage, features, what each verdict does, no-reply and inactive-issue days, fix label, trusted roles, protected labels), and the defaults (`defaults`).", input_schema: obj({}) },
        maintainer_brief_fix: {
          description:
            "Hand a real issue's fix to an Engineer: repo, number and the brief (the symptom, the commit you judged at, the path:line, the reproduction, the exact change wanted). Code answers the fix already in flight instead (an open fix task, or an open PR from the repo that says it closes the issue), and otherwise files the Engineer's task, whose pull request is asked to say `Fixes <repo>#<n>` (with `refs: true`, a bundle's bug part: `Refs`, so the issue stays open on its decision). One brief makes one task; the merge, a cancelled attempt and a PR closed unmerged are followed in code.",
          input_schema: { ...obj({ repo: { type: "string" }, number: { type: "integer", minimum: 1 }, brief: { type: "string" }, refs: { type: "boolean" } }), required: ["repo", "number", "brief"] },
        },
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
      const handler = rest.replace(/^maintainer\./, "");
      if (handler === "on_github") return onGithub(input, ctx);
      if (handler === "on_core") return onCore(input, ctx);
      if (handler === "on_own") return onOwn(input, ctx);
      throw new Error(`maintainer has no subscriber ${rest}`);
    },
  },
});

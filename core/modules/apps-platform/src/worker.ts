// The worker entry: the module's tools (main.ts) plus its cutover import op and its subscribers, which live apart so the tools
// file stays the tools' alone.
import { defineModule, type HostApi } from "@aidenhq/core-sdk";
import { onGithub, onPreviews } from "./previews.ts";
import legacyImport from "./legacy-import.ts";
import tools from "./main.ts";

// `subscriber:apps-platform.<handler>`: pull request previews (previews.ts).
const subscribers: Record<string, (input: unknown, ctx: HostApi) => Promise<unknown>> = { on_github: onGithub, on_previews: onPreviews };

export default defineModule({
  ...tools,
  ops: {
    ...tools.ops,
    legacy_import: legacyImport,
    subscriber: (rest, input, ctx) => {
      const fn = subscribers[rest.replace(/^apps-platform\./, "")];
      if (!fn) throw new Error(`apps-platform has no subscriber ${rest}`);
      return fn(input, ctx);
    },
  },
});

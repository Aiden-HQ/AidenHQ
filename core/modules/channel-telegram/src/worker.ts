import { defineModule } from "@aidenhq/core-sdk";
import { handle } from "./chat.ts";
import legacyImport from "./legacy-import.ts";
import { NOTICE, sendNotice } from "./notice.ts";
import { DECL, listen, webhook } from "./updates.ts";

export default defineModule({
  ops: {
    legacy_import: legacyImport,
    // `source:telegram_bot.<op>`: a pushed source, never polled.
    source: (rest, input, ctx) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl: DECL, listen: true };
      if (op === "scopes") return [];
      if (op === "listen") return listen(input, ctx);
      if (op === "webhook") return webhook(input, ctx);
      throw new Error(`the bot's updates are pushed: no ${op}`);
    },
    // `subscriber:channel-telegram.<handler>`.
    subscriber: (rest, input) => handle(rest.slice(rest.indexOf(".") + 1), input),
  },
  hooks: { tools: () => ({ telegram_bot: { send_notice: { description: "A notice to the owner's own paired Telegram chat (the kernel's notice queue sends these).", input_schema: NOTICE } } }) },
  plans: { telegram_bot: { send_notice: sendNotice } },
});

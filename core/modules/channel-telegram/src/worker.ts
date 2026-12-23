import { defineModule } from "@aidenhq/core-sdk";
import { handle } from "./chat.ts";
import { botLink } from "./pair.ts";
import { NOTICE, sendNotice, sendTyping, sendUnpaired, SETTLE, settleQuestion, TYPING, UNPAIRED_INPUT } from "./notice.ts";
import { DECL, listen, webhook } from "./updates.ts";

export default defineModule({
  ops: {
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
  tools: { telegram_bot: { bot_link: botLink } },
  hooks: {
    tools: () => ({
      telegram_bot: {
        bot_link: { description: "The address that opens this bot in Telegram, for the owner's pairing: https://t.me/<bot>?start= (this module's own).", input_schema: { type: "object", properties: {} } },
        send_notice: { description: "A notice to the owner's own paired Telegram chat (the kernel's notice queue sends these).", input_schema: NOTICE },
        settle_question: { description: "Says on a question's own message how it ended and takes its buttons off (the kernel's notice queue sends these).", input_schema: SETTLE },
        send_typing: { description: "Shows \"typing…\" in the owner's paired Telegram chat while an answer is being written (this module's own).", input_schema: TYPING },
        send_unpaired: { description: "Tells a private Telegram chat that isn't the owner's that this bot is private (this module's own).", input_schema: UNPAIRED_INPUT },
      },
    }),
  },
  plans: { telegram_bot: { send_notice: sendNotice, send_typing: sendTyping, send_unpaired: sendUnpaired, settle_question: settleQuestion } },
});

import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { handle } from "./chat.ts";
import { whatsapp } from "./source.ts";

export default defineModule({
  ops: {
    source: sourceOps({ whatsapp: whatsapp() }),
    // `subscriber:whatsapp.<handler>`.
    subscriber: (rest, input, ctx) => handle(rest.slice(rest.indexOf(".") + 1), input, ctx),
  },
});

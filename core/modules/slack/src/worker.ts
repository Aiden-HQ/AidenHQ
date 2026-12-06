import { defineModule } from "@aidenhq/core-sdk";
import { handle } from "./owner.ts";

export default defineModule({
  ops: {
    // `subscriber:slack.<handler>`, the handler the `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("slack.") ? rest.slice("slack.".length) : rest, input, ctx),
  },
});

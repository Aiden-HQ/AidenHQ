import { callNow, defineModule, sourceOps } from "@aidenhq/core-sdk";
import { primerSource } from "./source.ts";
import { docActivity } from "./wake.ts";

export default defineModule({
  ops: {
    source: sourceOps({ primer: primerSource({ now: callNow }) }),
    // `subscriber:primer.<handler>`.
    subscriber: (rest, input, ctx) => {
      const handler = rest.slice(rest.indexOf(".") + 1);
      if (handler === "doc_activity") return docActivity(input, ctx);
      throw new Error(`no handler ${handler}`);
    },
  },
});

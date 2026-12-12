import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: { peer: { peer_call: (input, ctx) => ctx.host("services.call" as string, input) } },
});

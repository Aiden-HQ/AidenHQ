import { defineModule } from "@aidenhq/core-sdk";
import { check, open } from "./advisories.ts";
import { preview } from "./share.ts";

export default defineModule({
  tools: {
    library_hub: {
      share_preview: (input, ctx) => preview(input, ctx),
      advisories: (_input, ctx) => open(ctx),
      advisories_check: (_input, ctx) => check(ctx),
    },
  },
});

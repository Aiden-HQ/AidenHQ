import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    hang: {
      spin: () => {
        for (;;);
      },
      ok: () => "ok",
    },
  },
});

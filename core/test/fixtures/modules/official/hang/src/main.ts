import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    hang: {
      // Tells the kernel it started (a host function the test registers, when it does), then blocks forever.
      spin: async (_input, ctx) => {
        await ctx.host("test.spinning", {}).catch(() => undefined);
        for (;;);
      },
      ok: () => "ok",
    },
  },
});

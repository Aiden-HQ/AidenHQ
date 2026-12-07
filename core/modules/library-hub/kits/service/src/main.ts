import { defineModule } from "@aidenhq/core-sdk";

export default defineModule({
  tools: {
    // Quoted: build_kit serves this kit under the builder's module name, which may hold a hyphen.
    "kit": {
      // The module's own service, at the address the kernel derives for it; no other host is reachable from here.
      kit_get: (input: { path?: string }, ctx) => ctx.host("services.call", { service: "kit", path: input.path ?? "/" }),
    },
  },
});

import { defineModule } from "@aidenhq/core-sdk";

// Calls whatever service and path the test names, so the kernel's checks are what is tested.
export default defineModule({
  tools: { svc: { svc_call: (input, ctx) => ctx.host("services.call" as string, input) } },
});

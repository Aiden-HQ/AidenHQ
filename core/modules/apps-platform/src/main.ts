import { defineModule } from "@aidenhq/core-sdk";
import { deploy, list, logs, restart, rollback, show } from "./deploy.ts";

export default defineModule({
  tools: {
    apps: {
      app_list: (_input, ctx) => list(ctx),
      app_status: (input, ctx) => show(input, ctx),
      app_logs: (input, ctx) => logs(input, ctx),
      app_deploy: (input, ctx) => deploy(input, ctx),
      app_restart: (input, ctx) => restart(input, ctx),
      app_rollback: (input, ctx) => rollback(input, ctx),
    },
  },
});

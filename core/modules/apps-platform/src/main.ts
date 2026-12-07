import { defineModule } from "@aidenhq/core-sdk";
import { deploy, list, logs, restart, rollback, show } from "./deploy.ts";
import { dataDeclared, dataTools } from "./data.ts";

const notYet = (tool: string) => ({ ok: false, error: `${tool} is not available in this release yet` });

export default defineModule({
  tools: {
    apps: {
      app_list: (_input, ctx) => list(ctx),
      app_status: (input, ctx) => show(input, ctx),
      app_logs: (input, ctx) => logs(input, ctx),
      // These tools land with the tools PR (E2c, with the browser renderer and the warehouse reads); the module is not in the default bundle until then, and each answers plainly.
      app_view: () => notYet("app_view"),
      app_check: () => notYet("app_check"),
      web_view: () => notYet("web_view"),
      app_page_canary: () => notYet("app_page_canary"),
      app_deploy: (input, ctx) => deploy(input, ctx),
      app_restart: (input, ctx) => restart(input, ctx),
      app_rollback: (input, ctx) => rollback(input, ctx),
      ...dataTools,
    },
  },
  hooks: { tools: () => ({ apps: dataDeclared }) },
});

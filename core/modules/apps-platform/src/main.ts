import { defineModule } from "@aidenhq/core-sdk";
import { deploy, list, logs, restart, rollback, show } from "./deploy.ts";
import { appCheck, appView, pageCanary, webView } from "./render.ts";

const notYet = (tool: string) => ({ ok: false, error: `${tool} is not available in this release yet` });

export default defineModule({
  tools: {
    apps: {
      app_list: (_input, ctx) => list(ctx),
      app_status: (input, ctx) => show(input, ctx),
      app_logs: (input, ctx) => logs(input, ctx),
      // These tools land with the tools PR (E2c, with the browser renderer and the warehouse reads); the module is not in the default bundle until then, and each answers plainly.
      app_view: (input, ctx) => appView(input, ctx),
      app_check: (input, ctx) => appCheck(input, ctx),
      web_view: (input, ctx) => webView(input, ctx),
      app_page_canary: () => pageCanary(),
      app_api: () => notYet("app_api"),
      app_build_update: () => notYet("app_build_update"),
      warehouse_query: () => notYet("warehouse_query"),
      source_new: () => notYet("source_new"),
      source_ack: () => notYet("source_ack"),
      app_deploy: (input, ctx) => deploy(input, ctx),
      app_restart: (input, ctx) => restart(input, ctx),
      app_rollback: (input, ctx) => rollback(input, ctx),
    },
  },
});

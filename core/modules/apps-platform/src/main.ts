import { defineModule } from "@aidenhq/core-sdk";
import { deploy, list, logs, restart, rollback, show } from "./deploy.ts";
import { dataDeclared, dataTools } from "./data.ts";
import { appIncident } from "./incidents.ts";
import { statefulArgs } from "./stateful.ts";
import { previewCheck } from "./previews.ts";
import { appCheck, appView, pageCanary, webView } from "./render.ts";

// What app_list and app_status answer (the tools' descriptions in data.ts): a declared app with no generation on this core yet is
// `state: "pending"`; one whose module is not loaded is `state: "unknown"`. Neither is a confirmed outage.

export default defineModule({
  tools: {
    apps: {
      app_list: (_input, ctx) => list(ctx),
      app_status: (input, ctx) => show(input, ctx),
      app_logs: (input, ctx) => logs(input, ctx),
      app_view: (input, ctx) => appView(input, ctx),
      app_check: (input, ctx) => appCheck(input, ctx),
      web_view: (input, ctx) => webView(input, ctx),
      app_page_canary: (input, ctx) => pageCanary(input, ctx),
      app_deploy: (input, ctx) => deploy(input, ctx),
      app_deploy_stateful: (input, ctx) => deploy(input, ctx, { reviewed: true }),
      app_restart: (input, ctx) => restart(input, ctx),
      app_rollback: (input, ctx) => rollback(input, ctx),
      app_incident: (input, ctx) => appIncident(input, ctx),
      ...dataTools,
    },
  },
  hooks: { tools: () => ({ apps: dataDeclared }), args: statefulArgs },
  ops: {
    preview: (rest, input, ctx) => {
      if (rest !== "check") throw new Error(`apps-platform has no op preview:${rest}`);
      return previewCheck(input, ctx);
    },
  },
});

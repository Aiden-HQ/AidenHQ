// The Apps pages' calls: the apps platform's module tools through its page (`POST /api/pages/apps/tools/<tool>`), who opens an
// app through the Board's own access routes, and starting a request for an agent.
import { kernel, path, type C, type In, type Of } from "../../kernel";
import { modulesApi } from "../../kernel-modules";
import { tasksApi } from "../../kernel-tasks";
import { APPS_PAGE, BUILDER_KEYS, readApps, readDeploys, readLogs, writeBuilding, writeFailure, type AppAccess } from "./data";

type RunTool = "app_deploy" | "app_restart" | "app_rollback";

export const appsApi = {
  list: () => modulesApi.tool(APPS_PAGE, "app_list", {}).then((r) => readApps(r.result)),
  /** The teammates being designed or just hired: the same record as an app's build, by `kind`. */
  teammateBuilds: () => appsApi.list().then((d) => ({ builds: d.builds.filter((b) => b.kind === "teammate") })),
  status: (name: string) => modulesApi.tool(APPS_PAGE, "app_status", { name }).then((r) => readDeploys(r.result)),
  logs: (name: string) => modulesApi.tool(APPS_PAGE, "app_logs", { name }).then((r) => readLogs(r.result)),
  /** Deploy (the app's newest commit), restart or roll back: one press, one `request` id. Resolves to why the platform did not,
   * and whether a deploy is still building its image. */
  run: (tool: RunTool, name: string, request: string) => modulesApi.tool(APPS_PAGE, tool, { name }, request).then((r) => ({ failure: writeFailure(r.result), building: writeBuilding(r.result) })),
  access: () => kernel.get<Of<typeof C.AppAccessList>>("/api/app-access").then((r) => r.apps),
  setAccess: (app: string, body: In<typeof C.AppAccessSet>) => kernel.post<AppAccess>(path`/api/apps/${app}/access`, body satisfies In<typeof C.AppAccessSet>),
  /** `role` null removes the person's row. */
  setRole: (app: string, email: string, role: string | null) => kernel.post<AppAccess>(path`/api/apps/${app}/roles`, { email, role } satisfies In<typeof C.AppRoleSet>),
  /** A new request for an agent (the App builder, the agent builder): its task's identifier. */
  newChat: (text: string, agent: string) => kernel.post<Of<typeof C.NewChatOut>>("/api/chats", { text, agent } satisfies In<typeof C.NewChat>),
  comment: tasksApi.comment,
  /** The agents that build, found on the roster by the keys their modules declare. */
  builders: () =>
    kernel.get<Of<typeof C.Agents>>("/api/agents").then(({ roster }) => {
      const pick = (key: string) => {
        const a = roster.find((x) => x.key === key);
        return a ? { key, name: a.name } : null;
      };
      return { app: pick(BUILDER_KEYS.app), teammate: pick(BUILDER_KEYS.teammate) };
    }),
};

// A teammate's "How to reach" card: every way people get to it, each with its real state. The ways are the entries
// channel modules contribute to `board.reach` (an agent's own app, an email address): a list setting with one entry per
// agent (`{ agent, … }`), and for an app the secret map holding its tokens. Real state only: the setting's value and
// which of the map's keys are stored, never a value or a module's name.
import { z } from "zod";
import { refuse, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { TeammateReach } from "./contract.ts";
import type { PagesDeps } from "./pages.ts";
import { NoInput, route, type AnyRoute } from "./route.ts";

const Point = z.object({ id: z.string(), label: z.string(), kind: z.enum(["app", "address"]), setting: z.string(), secret_map: z.string().optional(), status_view: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/).optional() });
type Row = z.infer<typeof TeammateReach>["rows"][number];
const AGENT_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type ReachDeps = Pick<PagesDeps, "store" | "pages" | "settings" | "secrets"> & {
  // Whether people can already reach every teammate through a connected channel bot of a module offering reach.
  bot(ws: WorkspaceId): Promise<boolean>;
  // The module's own word on an app (its status view): `on` or something wrong, and what to say; undefined when it has none.
  status(ws: WorkspaceId, module: string, view: string, agent: string): Promise<{ state: string; detail: string } | undefined>;
};

async function points(store: Store, ws: WorkspaceId): Promise<(z.infer<typeof Point> & { module: string })[]> {
  const { rows } = await store.pool.query("select contributor, entry from core.module_contributions where workspace_id = $1 and point = 'board.reach' order by contributor, id", [ws]);
  return rows.flatMap((r) => {
    const p = Point.safeParse(r.entry);
    return p.success ? [{ ...p.data, module: String(r.contributor) }] : [];
  });
}

export function reachRoutes(d: ReachDeps): AnyRoute[] {
  return [
    route({
      method: "GET",
      path: "/api/teammates/:key/reach",
      auth: "session",
      input: NoInput,
      output: TeammateReach,
      async handle(ctx) {
        if (!ctx.user) return refuse("not_owner", "sign in as the owner");
        const agent = ctx.params.key ?? "";
        if (!AGENT_KEY.test(agent)) return refuse("not_found", `no teammate called ${agent}`);
        const pages = d.pages.pages(ctx.ws);
        const rows = await Promise.all(
          (await points(d.store, ctx.ws)).map(async (p): Promise<Row> => {
            // Manage opens the module's page that keeps the secret map or lists the setting, else its first page.
            const own = pages.filter((x) => x.module === p.module);
            const page = (own.find((x) => (p.secret_map && x.secret_maps?.some((s) => s.secret === p.secret_map)) || x.settings?.includes(p.setting)) ?? own[0])?.id;
            const row = { id: `${p.module}:${p.id}`, label: p.label, kind: p.kind, manage: { module: p.module, ...(page ? { page } : {}) } };
            const value = (await d.settings.read(ctx.ws, [{ kind: "setting", key: p.setting }]))[0]?.value;
            // An entry is `{ agent, … }` or the bare key, as the setting accepts either.
            const entries = (Array.isArray(value) ? value : []).map((e) => (typeof e === "string" ? { agent: e } : e)).filter((e): e is Record<string, unknown> => isMap(e) && e.agent === agent);
            if (!entries.length) return { ...row, state: "off", detail: p.kind === "address" ? "No address yet" : "Not set up" };
            if (p.kind === "address") {
              const address = [...new Set(entries.flatMap((e) => (typeof e.address === "string" && e.address ? [e.address] : [])))];
              return address.length ? { ...row, state: "on", detail: address.join(", "), address } : { ...row, state: "off", detail: "No address yet" };
            }
            // A dedicated app works once its tokens are stored; a read that fails is no answer, never a yes.
            const keys = p.secret_map ? await d.secrets.keys(ctx.ws, p.module, p.secret_map).catch(() => null) : [agent];
            if (!keys) return { ...row, state: "needs", detail: "Can't check its app tokens right now" };
            if (!keys.includes(agent)) return { ...row, state: "needs", detail: "Waiting for its app tokens" };
            // The module's own word on whether the tokens work (a broken pair, a rotated token), where it gives one.
            if (p.status_view) {
              const said = await d.status(ctx.ws, p.module, p.status_view, agent);
              const state = said?.state === "on" ? "on" : "needs";
              return { ...row, state, detail: typeof said?.detail === "string" ? said.detail : "Waiting for its first connection" };
            }
            return { ...row, state: "on", detail: "Connected as its own app" };
          }),
        );
        return { rows, address: rows.some((r) => r.state === "on" && (r.address?.length ?? 0) > 0), bot: await d.bot(ctx.ws) };
      },
    }),
  ];
}

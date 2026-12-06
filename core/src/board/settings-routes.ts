import { z } from "zod";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { Subject, whenActive, type Change } from "../settings/index.ts";
import type { Tx } from "../store/index.ts";
import { route, type Route } from "./route.ts";
import { RevisionRow, Revisions, RevisionsQuery, SettingDeclWire, SettingRow, SettingsRead, SettingsSave, SettingsSaved, SettingsScope, SettingsUndo } from "./contract.ts";
import type { BoardDeps } from "./ports.ts";

type Revs = Awaited<ReturnType<BoardDeps["settings"]["revisions"]>>;

// Resolves who made each revision to a name (the owner reads "You").
async function revisionViews(tx: Tx, ws: WorkspaceId, user: UserId, revs: Revs): Promise<RevisionRow[]> {
  const names = new Map<string, string>();
  const ids: string[] = [...new Set(revs.flatMap((r): string[] => (r.by.kind === "user" ? [r.by.user] : r.by.kind === "agent" ? [r.by.agent] : [])))];
  if (ids.length) {
    const { rows } = await tx.query("select id::text as id, name from core.users where workspace_id = $1 and id::text = any($2) union all select id::text, name from core.agents where workspace_id = $1 and id::text = any($2)", [ws, ids]);
    for (const r of rows) names.set(z.string().parse(r.id), z.string().parse(r.name));
  }
  return revs.map((r) => {
    const who = r.by.kind === "user" ? (r.by.user === user ? "You" : (names.get(r.by.user) ?? "A user")) : r.by.kind === "agent" ? (names.get(r.by.agent) ?? "An agent") : r.by.kind;
    return {
      id: r.id,
      seq: r.seq,
      by: { kind: r.by.kind, name: who },
      via: r.via,
      undoes: r.undoes,
      hostState: r.host_state,
      at: r.at.toISOString(),
      changes: r.changes.map((c) => ({ subject: c.subject_key, before: c.before, after: c.after })),
    };
  });
}

const hostOf = (state: string | null | undefined): SettingRow["host"] => (state === "pending" || state === "applied" || state === "failed" ? state : undefined);

export function settingsRoutes(d: BoardDeps): Route[] {
  const { store, settings } = d;
  const owner = (user: UserId | undefined): user is UserId => user !== undefined;
  const noOwner = refuse("not_owner", "sign in as the owner");

  return [
    route({
      method: "GET",
      path: "/api/settings",
      auth: "session",
      input: SettingsScope,
      output: SettingsRead,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        const user = ctx.user;
        const catalog = settings.catalog(ctx.ws);
        const all = await settings.read(ctx.ws);
        const values = new Map(all.map((r) => [r.key, r.value]));
        const mine = new Set(catalog.all().filter(([, v]) => v.module === ctx.input.scope).map(([k]) => `setting:${k}`));
        const revs = (await settings.revisions(ctx.ws, { limit: 200 })).filter((r) => r.changes.some((c) => mine.has(c.subject_key))).slice(0, 30);
        const hostState = new Map<string, string | null>();
        for (const r of revs) for (const c of r.changes) if (!hostState.has(c.subject_key)) hostState.set(c.subject_key, r.host_state);
        return {
          rows: all
            .filter((r) => mine.has(r.key))
            .map((r) => {
              const decl = r.subject.kind === "setting" ? catalog.decl(r.subject.key)?.decl : undefined;
              return SettingRow.parse({
                subject: r.subject,
                key: r.key,
                value: r.value,
                ...(r.default !== undefined ? { default: r.default } : {}),
                rev: r.rev,
                overridden: r.overridden,
                ...(decl ? { decl: SettingDeclWire.parse(decl) } : {}),
                active: decl ? whenActive(decl, (k) => values.get(k)) : true,
                ...(decl?.apply === "host" && hostOf(hostState.get(r.key)) ? { host: hostOf(hostState.get(r.key)) } : {}),
              });
            }),
          revisions: await store.tx((tx) => revisionViews(tx, ctx.ws, user, revs)),
        };
      },
    }),
    route({
      method: "POST",
      path: "/api/settings",
      auth: "session",
      input: SettingsSave,
      output: SettingsSaved,
      tool: "change_settings",
      async handle(ctx): Promise<unknown> {
        if (!owner(ctx.user)) return noOwner;
        const changes: Change[] = [];
        for (const c of ctx.input.changes) {
          const subject = Subject.safeParse(c.subject);
          if (!subject.success) return refuse("invalid", subject.error.issues.map((i) => i.message).join("; "));
          changes.push({ subject: subject.data, value: c.value, base: c.base });
        }
        const page = ctx.input.page;
        const keys = page ? d.ports?.pages?.keysOf(ctx.ws, page) : undefined;
        if (page && !keys) return refuse("unknown_page", "no module page by that name");
        // The refusal goes back whole, so a stale base reaches the web with its subject, value and revision.
        return settings.ownerSave(ctx.ws, ctx.user, changes, page ? "page" : ctx.via, keys);
      },
    }),
    route({
      method: "POST",
      path: "/api/settings/undo",
      auth: "session",
      input: SettingsUndo,
      output: SettingsSaved,
      async handle(ctx): Promise<Refusal | z.infer<typeof SettingsSaved>> {
        if (!owner(ctx.user)) return noOwner;
        return settings.undo(ctx.ws, ctx.input.revision, ctx.user, ctx.via);
      },
    }),
    route({
      method: "GET",
      path: "/api/settings/revisions",
      auth: "session",
      input: RevisionsQuery,
      output: Revisions,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        const user = ctx.user;
        const revs = await settings.revisions(ctx.ws, { ...(ctx.input.subject ? { subject: ctx.input.subject } : {}), limit: ctx.input.limit });
        return { revisions: await store.tx((tx) => revisionViews(tx, ctx.ws, user, revs)) };
      },
    }),
  ];
}

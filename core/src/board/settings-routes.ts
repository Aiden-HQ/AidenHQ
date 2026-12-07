import { z } from "zod";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { Subject, suggestAddress, whenActive, type Change } from "../settings/index.ts";
import type { Tx } from "../store/index.ts";
import { NoInput, route, type Route } from "./route.ts";
import { Marketplaces, RefusedUpdate, RevisionRow, Revisions, RevisionsQuery, SettingDeclWire, SettingRow, SettingsRead, SettingsSave, SettingsSaved, SettingsScope, SettingsUndo, SkillList, UpdateRetried, UpdateRetry, UpdateStatus } from "./contract.ts";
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

const hostOf = (state: string | null | undefined): SettingRow["host"] => (state === "pending" || state === "applied" || state === "failed" || state === "waiting_updater" ? state : undefined);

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
        // A page's own list: the keys it may propose, which can name another module's setting (the Maintainer's repos are the github module's).
        const pageKeys = ctx.input.page ? d.ports?.pages?.keysOf(ctx.ws, ctx.input.page) : undefined;
        if (ctx.input.page && !pageKeys) return refuse("unknown_page", "no module page by that name");
        const mine = new Set((pageKeys ?? catalog.all().filter(([, v]) => v.module === ctx.input.scope).map(([k]) => k)).map((k) => `setting:${k}`));
        const revs = await settings.revisions(ctx.ws, { subjects: [...mine], limit: 30 });
        const hostState = await settings.hostStates(ctx.ws, [...mine]);
        const email = z.string().optional().parse((await store.pool.query("select email from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null limit 1", [ctx.ws])).rows[0]?.email);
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
                active: decl ? whenActive(decl, (k) => values.get(`setting:${k}`)) : true,
                ...(decl?.suggest && suggestAddress(decl.suggest, decl.pattern, email) ? { suggestion: suggestAddress(decl.suggest, decl.pattern, email) } : {}),
                ...(decl?.apply === "host" && hostOf(hostState.get(r.key)?.state) ? { host: hostOf(hostState.get(r.key)?.state) } : {}),
                ...(decl?.apply === "host" && hostState.get(r.key)?.state === "failed" && hostState.get(r.key)?.detail ? { hostDetail: hostState.get(r.key)?.detail } : {}),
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
      path: "/api/marketplaces",
      auth: "session",
      input: NoInput,
      output: Marketplaces,
      // Each saved source with its revision (a save's base) and the enabled modules that run from it, which keep it saved.
      // Adding, moving and removing are saves of the `marketplace` subject through POST /api/settings.
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        // The pin and its revision in one statement, so a save based on what this shows never passes over a newer move.
        const { rows } = await store.pool.query(
          `select m.name, m.url, m.sha, coalesce(r.rev, 0) as rev,
             coalesce(array_agg(d.name order by d.name) filter (where d.name is not null), '{}') as used_by from core.marketplaces m
           left join core.subject_revs r on r.workspace_id = m.workspace_id and r.subject_key = 'marketplace:' || m.name
           left join core.modules d on d.workspace_id = m.workspace_id and d.enabled and d.source->>'marketplace' = m.name
           where m.workspace_id = $1 group by m.name, m.url, m.sha, r.rev order by m.name`,
          [ctx.ws],
        );
        const list = rows.map((r) => z.object({ name: z.string(), url: z.string(), sha: z.string(), rev: z.coerce.number(), used_by: z.array(z.string()) }).parse(r));
        return { marketplaces: list.map((m) => ({ name: m.name, url: m.url, sha: m.sha, rev: m.rev, usedBy: m.used_by })) };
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
    // The update the reviewer refused, for the Retry control beside the auto_update toggle: the exact release, never "newest".
    route({
      method: "GET",
      path: "/api/settings/updates/refused",
      auth: "session",
      input: NoInput,
      output: RefusedUpdate,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        const port = d.ports?.updates;
        const r = port ? await port.refused() : undefined;
        return r ? { release: r.release, manifestSha256: r.manifestSha256, reason: r.reason, at: r.at } : null;
      },
    }),
    // Settings › Skills: what the every-agent list can name.
    route({
      method: "GET",
      path: "/api/skills",
      auth: "session",
      input: NoInput,
      output: SkillList,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        return { skills: d.ports?.skills?.list(ctx.ws) ?? [] };
      },
    }),
    // Settings › Updates' Version row: what runs and what is available (the updater's own state; the hourly check keeps it fresh).
    route({
      method: "GET",
      path: "/api/settings/updates/status",
      auth: "session",
      input: NoInput,
      output: UpdateStatus,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        const port = d.ports?.updates;
        return port ? await port.status() : null;
      },
    }),
    // Update now: the loop checks at once and takes the newest approved release whatever the hour or the auto_update setting.
    route({
      method: "POST",
      path: "/api/settings/updates/now",
      auth: "session",
      input: NoInput,
      output: UpdateRetried,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        const port = d.ports?.updates;
        if (!port) return refuse("not_wired", "the updater is not installed");
        return { said: await port.updateNow() };
      },
    }),
    // The owner's Retry: the loop re-runs that refused update through the review as the owner's own request (never a bypass).
    route({
      method: "POST",
      path: "/api/settings/updates/retry",
      auth: "session",
      input: UpdateRetry,
      output: UpdateRetried,
      async handle(ctx) {
        if (!owner(ctx.user)) return noOwner;
        const port = d.ports?.updates;
        if (!port) return refuse("not_wired", "the updater is not installed");
        return { said: await port.retry(ctx.input.manifestSha256) };
      },
    }),
  ];
}

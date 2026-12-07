// Observations only (deploys, incidents). Desired state is the compiled registry (config/apps.modules.yaml).
import { openDb, tx } from "@aidenhq/sdk/sqlite";
import { LIVE_KEPT_MS, type BuildKind, type BuildRow } from "./builds.js";

export interface Deploy {
  id: number; app: string; sha: string; images_json: string; by: string; at: number; status: string; detail: string; disqualified?: number;
  /** 1 when this healthy record's deploy ran the identity gate and it passed; NULL/0 when the gate never ran (a row from before
   * the gate existed, or a deploy recorded by a path that doesn't run it: a manual rollback's target). Only a verified healthy
   * record is rollback evidence that may be served unexamined. */
  gate?: number;
}
/** A pull request's preview (previews.ts): its parent app, PR, host port, the head it runs and the PR comment it keeps. */
export interface PreviewRow { name: string; app: string; pr: number; port: number; sha: string; status: string; at: number; comment_id: number | null; reason: string | null }
export interface Incident { id: number; app: string; opened_at: number; closed_at: number | null; kind: string; detail: string }

// One table for both kinds: an app's row key is its name (as before), a teammate's is `teammate:<name>`, so the two never collide.
const buildKey = (name: string, kind: BuildKind) => (kind === "teammate" ? `teammate:${name}` : name);
const parseBuild = (body: string) => ({ kind: "app", ...JSON.parse(body) }) as BuildRow;

export function openStore(path: string) {
  const db = openDb(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS deploys (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, sha TEXT, images_json TEXT, by TEXT, at INTEGER, status TEXT, detail TEXT);
    CREATE TABLE IF NOT EXISTS incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT, opened_at INTEGER, closed_at INTEGER, kind TEXT, detail TEXT);
    CREATE INDEX IF NOT EXISTS deploys_app ON deploys (app, id);
    CREATE TABLE IF NOT EXISTS running (app TEXT PRIMARY KEY, sha TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS withheld (app TEXT PRIMARY KEY, why TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS builds (name TEXT PRIMARY KEY, body TEXT NOT NULL, stage TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shots (app TEXT PRIMARY KEY, png BLOB NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS previews (name TEXT PRIMARY KEY, app TEXT NOT NULL, pr INTEGER NOT NULL, port INTEGER NOT NULL UNIQUE, sha TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL, comment_id INTEGER, reason TEXT);`);
  // A database from before `reason`: added here, under the write lock so two openers can't both try the ALTER.
  tx(db, () => {
    if (!(db.prepare(`PRAGMA table_info(previews)`).all() as { name: string }[]).some((c) => c.name === "reason")) db.exec(`ALTER TABLE previews ADD COLUMN reason TEXT`);
  });
  const getBuild = db.prepare(`SELECT body FROM builds WHERE name = ?`);
  const putBuild = db.prepare(`INSERT INTO builds (name, body, stage, updated_at) VALUES (@name, @body, @stage, @updated_at) ON CONFLICT (name) DO UPDATE SET body = excluded.body, stage = excluded.stage, updated_at = excluded.updated_at`);
  const allBuilds = db.prepare(`SELECT body FROM builds WHERE NOT (stage = 'live' AND updated_at < ?) ORDER BY updated_at DESC`);
  const dropOldBuilds = db.prepare(`DELETE FROM builds WHERE stage = 'live' AND updated_at < ?`);
  const putShot = db.prepare(`INSERT INTO shots (app, png, at) VALUES (?, ?, ?) ON CONFLICT (app) DO UPDATE SET png = excluded.png, at = excluded.at`);
  const getShot = db.prepare(`SELECT png, at FROM shots WHERE app = ?`);
  const shotAt = db.prepare(`SELECT at FROM shots WHERE app = ?`);
  const putPreview = db.prepare(`INSERT INTO previews (name, app, pr, port, sha, status, at, comment_id, reason) VALUES (@name, @app, @pr, @port, @sha, @status, @at, @comment_id, @reason)
    ON CONFLICT (name) DO UPDATE SET sha = excluded.sha, status = excluded.status, at = excluded.at, comment_id = excluded.comment_id, reason = excluded.reason`);
  const allPreviews = db.prepare(`SELECT * FROM previews ORDER BY app, pr`);
  const dropPreview = db.prepare(`DELETE FROM previews WHERE name = ?`);
  const setRunning = db.prepare(`INSERT INTO running (app, sha, at) VALUES (?, ?, ?) ON CONFLICT (app) DO UPDATE SET sha = excluded.sha, at = excluded.at`);
  const getRunning = db.prepare(`SELECT sha FROM running WHERE app = ?`);
  const clearRunning = db.prepare(`DELETE FROM running WHERE app = ?`);
  const setWithheld = db.prepare(`INSERT INTO withheld (app, why, at) VALUES (?, ?, ?) ON CONFLICT (app) DO UPDATE SET why = excluded.why, at = excluded.at`);
  const getWithheld = db.prepare(`SELECT why FROM withheld WHERE app = ?`);
  const clearWithheld = db.prepare(`DELETE FROM withheld WHERE app = ? RETURNING why`);
  // as: PRAGMA table_info's own shape, read at the schema boundary.
  const deployCols = (db.prepare(`PRAGMA table_info(deploys)`).all() as { name: string }[]).map((c) => c.name);
  if (!deployCols.includes("disqualified")) db.exec(`ALTER TABLE deploys ADD COLUMN disqualified INTEGER`);
  if (!deployCols.includes("gate")) db.exec(`ALTER TABLE deploys ADD COLUMN gate INTEGER`);
  const addDeploy = db.prepare(`INSERT INTO deploys (app, sha, images_json, by, at, status, detail, gate) VALUES (@app, @sha, @images_json, @by, @at, @status, @detail, @gate)`);
  const lastDeploy = db.prepare(`SELECT * FROM deploys WHERE app = ? ORDER BY id DESC LIMIT 1`);
  const goodDeploys = db.prepare(`SELECT * FROM deploys WHERE app = ? AND status = 'healthy' ORDER BY id DESC`);
  const anyPublishable = db.prepare(`SELECT 1 FROM deploys WHERE app = ? AND status = 'healthy' AND disqualified IS NULL LIMIT 1`);
  const recent = db.prepare(`SELECT * FROM deploys WHERE app = ? ORDER BY id DESC LIMIT ?`);
  const rolledBack = db.prepare(`UPDATE deploys SET status = 'rolled_back', detail = ltrim(detail || '; ' || ?, '; ') WHERE id = ?`);
  const disqualify = db.prepare(`UPDATE deploys SET disqualified = 1, detail = ltrim(detail || '; ' || ?, '; ') WHERE id = ?`);
  const deploysOf = db.prepare(`SELECT * FROM deploys WHERE app = ? AND sha = ? ORDER BY id DESC`);
  const openInc = db.prepare(`SELECT * FROM incidents WHERE app = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1`);
  const addInc = db.prepare(`INSERT INTO incidents (app, opened_at, kind, detail) VALUES (?, ?, ?, ?)`);
  const closeInc = db.prepare(`UPDATE incidents SET closed_at = ? WHERE app = ? AND closed_at IS NULL AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))`);
  return {
    /** The new deploy row's id. */
    addDeploy: (d: Omit<Deploy, "id">) =>
      Number(addDeploy.run({ app: d.app, sha: d.sha, images_json: d.images_json, by: d.by, at: d.at, status: d.status, detail: d.detail, gate: d.gate ?? null }).lastInsertRowid),
    lastDeploy: (app: string) => lastDeploy.get(app) as Deploy | undefined,
    /**
     * The deploy of what runs now: the last record, unless that one is of another commit than the running one (a build that
     * failed before anything started, a local app's in the build box, left the running commit in place behind it); then the
     * running commit's newest healthy record. A later attempt at the running commit itself always speaks for it.
     */
    deployed: (app: string) => {
      const last = lastDeploy.get(app) as Deploy | undefined;
      const sha = (getRunning.get(app) as { sha: string } | undefined)?.sha;
      if (!last || !sha || last.sha === sha) return last;
      return (deploysOf.all(app, sha) as unknown as Deploy[]).find((d) => d.status === "healthy") ?? last;
    },
    /**
     * The commit whose containers are up (set when `compose up` succeeds: deploy, rollback, auto-rollback; cleared when a
     * first deploy is stopped). Not the latest deployment record, which can be a failed deploy.
     */
    running: (app: string) => (getRunning.get(app) as { sha: string } | undefined)?.sha,
    setRunning: (app: string, sha: string, at = Date.now()) => void setRunning.run(app, sha, at),
    clearRunning: (app: string) => void clearRunning.run(app),
    goodDeploys: (app: string) => goodDeploys.all(app) as unknown as Deploy[],
    /**
     * Whether the app may be served. Three conditions, all cheap on a per-tick path: a revision in the `running` row (a
     * confirmed stop clears it, and a healthy row in the history proves nothing about what is up), no hold from a failed
     * teardown (that one may have left an older or unverified revision serving), and at least one healthy deploy that was
     * not found answering without sign-in. A disqualified row can stay healthy while its `down` failed, so the two are
     * separate columns; only one such row has to exist, never the whole history.
     */
    publishable: (app: string) => !!getRunning.get(app) && !getWithheld.get(app) && !!anyPublishable.get(app),
    /** Why the app's routes are withheld (a teardown that failed left something possibly serving), if they are. */
    withheld: (app: string) => (getWithheld.get(app) as { why: string } | undefined)?.why,
    /** Withholds the app's routes; true when that is a change (it was not withheld already). */
    withhold: (app: string, why: string, at = Date.now()) => {
      const was = !!getWithheld.get(app);
      void setWithheld.run(app, why, at);
      return !was;
    },
    /** A deploy recorded healthy is the proof that what is up is the commit that was checked: serve again. True when held. */
    unwithhold: (app: string) => !!clearWithheld.get(app),
    /** A healthy deploy that failed later (the post-deploy watch rolled it back): never a rollback target again. */
    markRolledBack: (id: number, why: string) => void rolledBack.run(why, id),
    /**
     * A healthy deploy found answering without sign-in: never a rollback target again, even when its `down` failed and
     * so its row cannot honestly be marked `rolled_back`.
     */
    disqualify: (id: number, why: string) => void disqualify.run(why, id),
    recentDeploys: (app: string, n = 5) => recent.all(app, n) as unknown as Deploy[],
    /**
     * Every deploy of one exact commit, newest first, over the whole table (never a window): a merged commit stops being
     * provable as deployed once the bounded list has moved past it, which is not the same as never having deployed.
     */
    deploysOf: (app: string, sha: string) => deploysOf.all(app, sha) as unknown as Deploy[],
    build: (name: string, kind: BuildKind = "app") => { const r = getBuild.get(buildKey(name, kind)) as { body: string } | undefined; return r ? parseBuild(r.body) : undefined; },
    putBuild: (b: BuildRow) => {
      void putBuild.run({ name: buildKey(b.name, b.kind), body: JSON.stringify(b), stage: b.stage, updated_at: b.updated_at });
      void dropOldBuilds.run(b.updated_at - LIVE_KEPT_MS);
    },
    /** Newest first; a live build drops out 7 days after its last update. */
    builds: (now = Date.now()) => (allBuilds.all(now - LIVE_KEPT_MS) as { body: string }[]).map((r) => parseBuild(r.body)),
    /** The newest app_view screenshot of an app (PNG bytes), for the board's Live stage. */
    putShot: (app: string, png: Buffer, at = Date.now()) => void putShot.run(app, png, at),
    shot: (app: string) => getShot.get(app) as { png: Uint8Array; at: number } | undefined,
    shotAt: (app: string) => (shotAt.get(app) as { at: number } | undefined)?.at,
    previews: () => allPreviews.all() as unknown as PreviewRow[],
    putPreview: (r: PreviewRow) =>
      void putPreview.run({ name: r.name, app: r.app, pr: r.pr, port: r.port, sha: r.sha, status: r.status, at: r.at, comment_id: r.comment_id ?? null, reason: r.reason ?? null }),
    dropPreview: (name: string) => void dropPreview.run(name),
    openIncident: (app: string) => openInc.get(app) as Incident | undefined,
    addIncident: (app: string, kind: string, detail: string, at = Date.now()) => Number(addInc.run(app, at, kind, detail).lastInsertRowid),
    /** Closes the app's open incident (of the given kinds only, when set). */
    closeIncident: (app: string, kinds?: string[], at = Date.now()) => Number(closeInc.run(at, app, kinds ? 1 : null, JSON.stringify(kinds ?? [])).changes) > 0,
  };
}
export type Store = ReturnType<typeof openStore>;

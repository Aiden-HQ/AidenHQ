import { z } from "zod";
import { append } from "../events/index.ts";
import { Actor, Authority, WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { SettingsPorts } from "./kinds.ts";
import { ctxOf, HOST_KEYS, lockSubjects, undo } from "./revisions.ts";
import { Subject } from "./decide.ts";

export type HostConfig = {
  revision: string;
  auto_update: unknown;
  timezone: unknown;
  exposure: unknown;
  domain?: unknown;
  board_hostname?: unknown;
  deadman_url?: unknown;
  foreign_enabled: string[];
};
export type HostResult = { revision: string; state: "applied" | "failed"; detail?: string };
/** Phase 7's updater client: the kernel pushes; the updater never calls the kernel. */
export type UpdaterClient = { config(body: HostConfig): Promise<HostResult>; status(): Promise<{ config?: HostResult }> };

const Pending = z.object({ workspace_id: WorkspaceId, id: z.string(), seq: z.coerce.number(), by: Actor, authority: Authority });
const ChangeRow = z.object({ subject_key: z.string(), subject: Subject, after: z.unknown(), rev: z.number() });
type Pending = z.infer<typeof Pending>;

/**
 * Pushes revisions that touch host settings (or a foreign-runtime module) to the updater, one at a time, oldest first,
 * and settles each: `applied`, `superseded` when newer revisions changed all its host subjects first, or `failed`, whose
 * undo is appended only while the revision is still current. With no updater the revisions stay pending.
 */
export function startHostApply(store: Store, ports: SettingsPorts, updater: UpdaterClient | undefined, o: { pollMs?: number; now?: () => Date } = {}) {
  const now = o.now ?? (() => new Date());
  let running: Promise<void> = Promise.resolve();
  let closed = false;

  const hostSubject = (ws: WorkspaceId, s: Subject) =>
    (s.kind === "setting" && HOST_KEYS.some((k) => k === s.key)) || (s.kind === "module" && ports.modules(ws).some((m) => m.name === s.module && m.foreign));

  const changesOf = async (tx: Tx, ws: WorkspaceId, id: string) =>
    (await tx.query("select subject_key, subject, after, rev from core.revision_changes where workspace_id = $1 and revision_id = $2", [ws, id])).rows.map((r) => ChangeRow.parse(r)).filter((c) => hostSubject(ws, c.subject));

  const mark = (tx: Tx, ws: WorkspaceId, id: string, state: "applied" | "superseded" | "failed", detail?: string) =>
    tx.query("update core.revisions set host_state = $3, host_detail = $4 where workspace_id = $1 and id = $2 and host_state = 'pending'", [ws, id, state, detail ?? null]);

  // The body for revision r: every host value as committed, except a subject a newer pending revision touches, which
  // takes its value as of r.
  async function body(tx: Tx, r: Pending): Promise<HostConfig> {
    const ws = r.workspace_id;
    const ctx = ctxOf(ws, ports, now());
    const out: Record<string, unknown> = {};
    for (const key of HOST_KEYS) {
      const { rows } = await tx.query(
        `select c.after, c.rev from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
         where c.workspace_id = $1 and c.subject_key = $2 and v.seq <= $3 order by v.seq desc limit 1`,
        [ws, `setting:${key}`, r.seq],
      );
      const newer = await tx.query(
        `select 1 from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id
         where c.workspace_id = $1 and c.subject_key = $2 and v.seq > $3 and v.host_state = 'pending'`,
        [ws, `setting:${key}`, r.seq],
      );
      let value: unknown;
      if (newer.rowCount) value = rows[0]?.after ?? null;
      else value = (await tx.query("select value from core.settings where workspace_id = $1 and key = $2", [ws, key])).rows[0]?.value ?? null;
      out[key] = value ?? ctx.catalog.decl(key)?.decl.default ?? null;
    }
    const has = await tx.query("select to_regclass('core.modules') is not null as ok");
    const enabled = has.rows[0]?.ok ? (await tx.query("select name from core.modules where workspace_id = $1 and enabled", [ws])).rows.map((x) => z.string().parse(x.name)) : [];
    const foreign = enabled.filter((n) => ports.modules(ws).some((m) => m.name === n && m.foreign)).sort();
    const opt = (k: string) => (out[k] === null || out[k] === undefined ? {} : { [k]: out[k] });
    return { revision: r.id, auto_update: out.auto_update, timezone: out.timezone, exposure: out.exposure, ...opt("domain"), ...opt("board_hostname"), ...opt("deadman_url"), foreign_enabled: foreign };
  }

  // A failed apply is undone only while every host subject still holds the revision's own result; otherwise a newer save
  // stands and is pushed next.
  async function failed(r: Pending, detail: string): Promise<void> {
    await store.tx(async (tx) => {
      const ws = r.workspace_id;
      const changes = await changesOf(tx, ws, r.id);
      const locks = await lockSubjects(tx, ws, changes.map((c) => c.subject));
      const current = changes.every((c) => locks.get(c.subject_key)?.rev === c.rev);
      await mark(tx, ws, r.id, "failed", detail);
      if (current) {
        const u = await undo(tx, ws, r.id, { by: { kind: "system" }, authority: r.authority, via: "updater" }, ctxOf(ws, ports, now()));
        if ("kind" in u) throw new Error(`settings: undoing failed host revision ${r.id}: ${u.why}`);
      }
      await append(tx, ws, {
        source: "core",
        sourceId: `notice.owner:host-failed:${r.id}`,
        kind: "notice.owner",
        actor: { kind: "system" },
        body: { revision: r.id, detail, undone: current },
      });
    });
  }

  async function settle(r: Pending, res: HostResult): Promise<void> {
    if (res.state === "applied") await store.tx((tx) => mark(tx, r.workspace_id, r.id, "applied"));
    else await failed(r, res.detail ?? "the updater could not apply it");
  }

  async function pass(): Promise<void> {
    if (!updater) return;
    const pendingRows = async () => (await store.pool.query("select workspace_id, id, seq, by, authority from core.revisions where host_state = 'pending' order by seq")).rows.map((r) => Pending.parse(r));
    // A kernel that restarted mid-push reconciles from the last config the updater finished, before pushing again.
    const st = await updater.status();
    const done = st.config;
    if (done) {
      const r = (await pendingRows()).find((p) => p.id === done.revision);
      if (r) await settle(r, done);
    }
    for (;;) {
      if (closed) return;
      const [r] = await pendingRows();
      if (!r) return;
      const superseded = await store.tx(async (tx) => {
        const mine = await changesOf(tx, r.workspace_id, r.id);
        if (!mine.length) return true;
        for (const c of mine) {
          const newer = await tx.query(
            "select 1 from core.revision_changes c join core.revisions v on v.workspace_id = c.workspace_id and v.id = c.revision_id where c.workspace_id = $1 and c.subject_key = $2 and v.seq > $3",
            [r.workspace_id, c.subject_key, r.seq],
          );
          if (!newer.rowCount) return false;
        }
        await mark(tx, r.workspace_id, r.id, "superseded");
        return true;
      });
      if (superseded) continue;
      const b = await store.tx((tx) => body(tx, r));
      await settle(r, await updater.config(b));
    }
  }

  // One pass at a time; an unreachable updater leaves revisions pending for the next pass.
  const kick = (): Promise<void> => {
    running = running.then(pass).catch((err: unknown) => console.error("settings: host apply waits for the updater:", err instanceof Error ? err.message : err));
    return running;
  };
  const sub = store.listen("core_settings", { notify: () => void kick(), reconnected: () => void kick() });
  const timer = setInterval(() => void kick(), o.pollMs ?? 60_000);
  void kick();
  return {
    kick,
    async close() {
      closed = true;
      clearInterval(timer);
      await (await sub).close();
      await running;
    },
  };
}

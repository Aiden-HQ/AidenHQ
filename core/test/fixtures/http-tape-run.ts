import { DeclResult, SourceDecl, type Json } from "@aidenhq/core-sdk";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { parse } from "yaml";
import { z } from "zod";
import { netPolicy, type NetPolicy } from "../../src/modhost/index.ts";
import { schemaOf } from "../../src/sources/index.ts";
import { openTape, withTape, type Tape, type TapeMode } from "./tape.ts";
import { dropModuleRoles } from "../harness.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A source run through the real module host on vendor traffic from a tape (the record script, and replays of private tapes): the module's own worker, the kernel's HTTP with the tape below credential injection, the real runner and page transaction. Replaying,
// no request leaves; recording, the vendor is the live one, read-only by the host's own rules.

// What a run wrote: each table's key columns and rows (vendor columns only), and the event keys
// `<connection>:<id>[:<revision>]`, the phase 0 capture's `source_key` without its release.
export type Output = { tables: Record<string, { key: string[]; rows: Record<string, Json>[] }>; events: string[] };

// The columns the kernel adds: never a vendor column.
export const HOST = new Set(["workspace_id", "baseline", "first_seen_at", "ingested_at", "seq", "tsv"]);

export const JsonValue: z.ZodType<Json> = z.lazy(() => z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(JsonValue), z.record(z.string(), JsonValue)]));

type Q = { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
const ident = pg.escapeIdentifier;

// Rows of the named tables in `schema` (as JSON, host columns dropped). `ws` narrows a new-core table to one workspace.
export async function tableRows(q: Q, schema: string, tables: { name: string; key: string[] }[], ws?: string): Promise<Output["tables"]> {
  const out: Output["tables"] = {};
  for (const t of tables) {
    const { rows } = await q.query(`select to_jsonb(t) - $1::text[] as r from ${ident(schema)}.${ident(t.name)} t${ws ? " where workspace_id = $2" : ""}`, ws ? [[...HOST], ws] : [[...HOST]]);
    out[t.name] = { key: t.key, rows: rows.map((r) => z.record(z.string(), JsonValue).parse(r.r)) };
  }
  return out;
}

// The run's event keys: every event its connection appended, as `<connection>:<id>[:<revision>]`.
export async function eventKeys(q: Q, ws: string, connection: string): Promise<string[]> {
  const { rows } = await q.query("select body->>'id' as id, body->>'revision' as revision from events.log where workspace_id = $1 and source = $2", [ws, connection]);
  return rows.map((r) => `${connection}:${String(r.id)}${r.revision == null ? "" : `:${String(r.revision)}`}`);
}

// What a run is given.
export type RunOpts = {
  // The module's folder (core/modules/<m>, or a test fixture), and the folders of the modules it requires.
  dir: string;
  requires?: string[];
  source: string;
  account: string;
  tape: TapeMode;
  // The kernel clock, frozen for the run: `live_since`, and the "now" every `start` is given, so time-parameterised
  // requests match the tape.
  now: Date;
  // Headers the connection credential injects (a replay may give a placeholder).
  credential?: Record<string, string>;
  // Waits this long at most for every scope to finish its first pass.
  timeoutMs?: number;
  // The vendor a recording reaches (a test's fake); default: the network, under the host's policy.
  vendor?: NetPolicy["request"];
  // The module's settings as the install holds them (what the source covers).
  settings?: Record<string, Json>;
  // Passes after the first: each moves the clock just past the latest scope due (by at least `gapMs`) and waits for every
  // scope to poll again. A recording also waits `gapMs` of real time first, so the vendor has news to tell.
  passes?: number;
  gapMs?: number;
};

// Runs the source until every scope is live and polled once, then returns what it wrote and the tape's unused answers.
export async function runSourceTape(o: RunOpts): Promise<{ output: Output; unused: string[]; missed: string[]; kinds: Record<string, number> }> {
  const official = mkdtempSync(join(tmpdir(), "ahq-port-"));
  for (const d of [o.dir, ...(o.requires ?? [])]) cpSync(d, join(official, basename(d)), { recursive: true });
  const manifest = z.object({ name: z.string(), sources: z.record(z.string(), z.object({ connection: z.string() })) }).parse(parse(readFileSync(join(o.dir, "manifest.yaml"), "utf8")));
  const connection = manifest.sources[o.source]?.connection;
  if (!connection) throw new Error(`module ${manifest.name} declares no source ${o.source}`);
  const opened = openTape(o.tape);
  // Requests a replay's tape had no answer for, even those the source caught and went on from.
  const missed: string[] = [];
  const tape: Tape = {
    ...opened,
    call: (key, req, live, keep) =>
      opened.call(key, req, live, keep).catch((err: unknown) => {
        if ("replay" in o.tape) missed.push(key);
        throw err;
      }),
  };
  const base = netPolicy();
  const h = await hostWorld({
    dirs: { official },
    net: { ...base, request: withTape(o.vendor ?? base.request, tape) },
    credentials: { [`${connection}/${o.account}`]: o.credential ?? { authorization: "Bearer tape" } },
    // Bulk ingest on: a tape covers every stream the source has, not just those the loaded features need.
    sourceNeeds: { bulkIngest: async () => true, enabled: async () => ({ features: [], appSources: [] }) },
  });
  try {
    h.clock.frozenAt = o.now.getTime();
    const api = h.core.sources;
    if (!api) throw new Error("the module host loaded no source");
    const declared = await h.host.workers.invoke(manifest.name, `source:${o.source}.decl`, {}, 30_000);
    if (!("ok" in declared)) throw new Error(`source ${o.source} gave no declaration: ${declared.why}`);
    const d = DeclResult.parse(declared.value);
    // A held vendor connection is never recorded: it would split live events with the instance that holds it.
    if (d.listen && "record" in o.tape) throw new Error(`source ${o.source} holds a vendor connection (listen): record its envelopes, not a tape`);
    const decl = SourceDecl.parse(d.decl);
    await h.db.owner.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = $2", [h.ws, connection]);
    // The account is signed in, as a sign-in would leave it, so the kernel's account sync keeps it connected.
    await h.db.owner.pool.query("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, $2, $3, true) on conflict do nothing", [h.ws, connection, o.account]);
    for (const [key, value] of Object.entries(o.settings ?? {})) await h.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, $2, $3)", [h.ws, key, JSON.stringify(value)]);
    const r = await api.connect(h.ws, o.source, o.account);
    if (r) throw new Error(`connect ${o.source}/${o.account}: ${r.why}`);
    const scopes = () => h.q("select state, live_run, covered_to, last_error, runs, next_at from core.source_scopes where source = $1 and account = $2 order by scope", [o.source, o.account]);
    // A time column as the driver reads it (a Date), to the millisecond.
    const ms = (v: unknown) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
    // Every scope live and idle, and each recurring one (`since`: the scopes due again) polled at or after `at`.
    const passed = (at: number, since: Set<number> = new Set()) =>
      until(
        `every ${o.source} scope finished a pass`,
        async () => {
          const rows = await scopes();
          const failed = rows.find((s) => s.last_error !== null);
          if (failed) throw new Error(`a ${o.source} pass failed: ${String(failed.last_error)}`);
          const fresh = (s: Record<string, unknown>, i: number) => s.covered_to !== null && (!since.has(i) || ms(s.covered_to) >= at);
          return rows.length > 0 && rows.every((s, i) => s.state === "live" && s.live_run === null && fresh(s, i)) && rows;
        },
        o.timeoutMs ?? 60_000,
      );
    let rows = await passed(o.now.getTime());
    for (let n = 1; n < (o.passes ?? 1); n++) {
      if ("record" in o.tape && o.gapMs) await Bun.sleep(o.gapMs);
      const t: number = h.clock.frozenAt ?? Date.now();
      const due = rows.flatMap((s) => (s.next_at === null ? [] : [ms(s.next_at) - t + 1000]));
      const next = t + Math.max(o.gapMs ?? 0, ...due);
      h.clock.frozenAt = next;
      rows = await passed(next, new Set(rows.flatMap((s, i) => (s.next_at === null ? [] : [i]))));
    }
    const tables = await tableRows(h.db.owner.pool, schemaOf(o.source), decl.tables.map((t) => ({ name: t.name, key: t.key })), h.ws);
    const output = { tables, events: await eventKeys(h.db.owner.pool, h.ws, connection) };
    // How many events of each kind it wrote: what a tape exercised, without its text.
    const kinds = Object.fromEntries((await h.q("select kind, count(*)::int as n from events.log where workspace_id = $1 and source = $2 group by kind order by kind", [h.ws, connection])).map((r) => [String(r.kind), Number(r.n)]));
    // Written only after a full pass: a failed recording never replaces a good tape.
    tape.close();
    return { output, unused: tape.unused(), missed, kinds };
  } finally {
    await h.close();
    await dropModuleRoles(h.db.url);
  }
}

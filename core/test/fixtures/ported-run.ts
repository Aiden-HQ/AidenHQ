import { DeclResult, SourceDecl } from "@aidenhq/core-sdk";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { netPolicy, type NetPolicy } from "../../src/modhost/index.ts";
import { openTape, schemaOf, withTape, type TapeMode } from "../../src/sources/index.ts";
import { dropModuleRoles } from "../harness.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { portedEvents, tableRows, type Output } from "./compare-mappers.ts";

// A ported source run through the real module host on vendor traffic from a tape (phase 4 Tasks 7-13): the module's own
// worker, the kernel's HTTP with the tape below credential injection, the real runner and page transaction. Replaying,
// no request leaves; recording (the record script), the vendor is the live one, read-only by the host's own rules.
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
};

// Runs the source until every scope is live and polled once, then returns what it wrote and the tape's unused answers.
export async function runPorted(o: RunOpts): Promise<{ output: Output; unused: string[] }> {
  const official = mkdtempSync(join(tmpdir(), "ahq-port-"));
  for (const d of [o.dir, ...(o.requires ?? [])]) cpSync(d, join(official, basename(d)), { recursive: true });
  const manifest = z.object({ name: z.string(), sources: z.record(z.string(), z.object({ connection: z.string() })) }).parse(parse(readFileSync(join(o.dir, "manifest.yaml"), "utf8")));
  const connection = manifest.sources[o.source]?.connection;
  if (!connection) throw new Error(`module ${manifest.name} declares no source ${o.source}`);
  const tape = openTape(o.tape);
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
    const r = await api.connect(h.ws, o.source, o.account);
    if (r) throw new Error(`connect ${o.source}/${o.account}: ${r.why}`);
    await until(
      `every ${o.source} scope finished a pass`,
      async () => {
        const rows = await h.q("select state, live_run, polled_at, last_error from core.source_scopes where source = $1 and account = $2", [o.source, o.account]);
        const failed = rows.find((s) => s.last_error !== null);
        if (failed) throw new Error(`a ${o.source} pass failed: ${String(failed.last_error)}`);
        return rows.length > 0 && rows.every((s) => s.state === "live" && s.live_run === null && s.polled_at !== null);
      },
      o.timeoutMs ?? 60_000,
    );
    const tables = await tableRows(h.db.owner.pool, schemaOf(o.source), decl.tables.map((t) => ({ name: t.name, key: t.key })), h.ws);
    const output = { tables, events: await portedEvents(h.db.owner.pool, h.ws, connection) };
    // Written only after a full pass: a failed recording never replaces a good tape.
    tape.close();
    return { output, unused: tape.unused() };
  } finally {
    await h.close();
    await dropModuleRoles(h.db.url);
  }
}

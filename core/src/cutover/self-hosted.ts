import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { serviceName } from "../kinds/index.ts";
import { CARRIED_ACCOUNT } from "./connections.ts";
import { carried, saved } from "./credentials.ts";
import { KIND, listed } from "./idmap.ts";
import { LEGACY_DEFAULTS, readInstance, saveIfDiffers } from "./settings.ts";
import type { Counts, StepCtx } from "./step.ts";

// Legacy's self-hosted Primer (`primer_mode: self-host`, legacy's default): its connector signed in to the module's own Primer server
// with `primer_pat_<primer_connector_token>`, a token that server seeds at every start. The release runs the same server on the carried
// database (services-carry), so the `primer` connection goes to it: its address is the kernel's own address for that service (the one
// plain-http address a connection may use) and its sign-in is the same token, carried as the connection's `default` account. Nothing
// is refreshed or signed in again. The token's value never reaches a log, an error or the report.

const MODULE = "primer";
const SERVICE = "primer-server";
const TOKEN = "primer_connector_token";
// The carry copies Primer's data only with both keys it was made with (services-carry): without the database's password there is no
// carried Primer, and provision makes a new token, so the connection is not pointed at it either.
const PASSWORD = "primer_db_password";

export async function importSelfHosted(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const dir = ctx.legacyVault;
  if (!dir) return counts;
  const settings = { ...LEGACY_DEFAULTS, ...(readInstance(ctx.src.root)?.settings ?? {}) };
  if (settings.primer_mode !== "self-host") return counts;
  const port = ctx.credentials;
  if (!port) throw new Error("self-hosted: the tail stage needs the module host to carry Primer's sign-in");
  const m = port.official().get(MODULE);
  const path = join(dir, TOKEN);
  const secret = existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8").trim() : "";
  const password = existsSync(join(dir, PASSWORD)) && statSync(join(dir, PASSWORD)).isFile();
  // Legacy never ran its Primer (the module off, or never applied), or its data is not carried: nothing to point the connection at.
  if (!m || !secret || !password) return counts;
  counts.legacy++;
  // One row per ref: a retry that ends differently replaces the earlier outcome's row, so the report never says both "reconnect it"
  // and "carried".
  const record = (kind: "connection" | "primer_carried", other: "connection" | "primer_carried", why: string) =>
    ctx.store.tx(async (tx) => {
      const ref = `${MODULE}/${CARRIED_ACCOUNT}`;
      await tx.query("delete from cutover.report where workspace_id = $1 and kind = $2 and ref = $3", [ctx.ws, other, ref]);
      await listed(tx, ctx.ws, "tail", { kind, ref, why });
    });
  const list = (why: string) => record("connection", "primer_carried", why);
  const carriedNote = (why: string) => record("primer_carried", "connection", why);
  const svc = m.services?.[SERVICE];
  if (!svc) {
    counts.dropped["no service"] = (counts.dropped["no service"] ?? 0) + 1;
    await list("legacy ran its own Primer, which this release does not: connect your organization's Primer instead");
    return counts;
  }
  const address = `http://${serviceName(MODULE, SERVICE)}:${svc.port}/mcp`;
  const r = await saveIfDiffers(ctx, { kind: "setting", key: "primer_mcp_url" }, address);
  if (typeof r === "object") {
    counts.dropped.refused = (counts.dropped.refused ?? 0) + 1;
    await list(`its address could not be set (${"refused" in r ? r.refused : "no such setting"}): connect it again`);
    return counts;
  }
  // The module host reads the saved address a moment later: the token is bound only once it does (as the sign-ins step waits).
  for (let i = 0; i < 100 && port.binding(MODULE).endpoint !== address; i++) await (port.pause ? port.pause(100) : Bun.sleep(100));
  if (port.binding(MODULE).endpoint !== address) {
    counts.dropped["no address"] = (counts.dropped["no address"] ?? 0) + 1;
    await list("its address was saved but the new core did not take it in time: connect it again");
    return counts;
  }
  const token = { access_token: `primer_pat_${secret}` };
  // Saved by an earlier run of this stage (the same token, bound as now): saving again would log a second sign-in.
  if (!(await saved(ctx, MODULE, CARRIED_ACCOUNT, { ...token, ...port.binding(MODULE) })) && !(await port.put(MODULE, CARRIED_ACCOUNT, token))) {
    counts.dropped.refused = (counts.dropped.refused ?? 0) + 1;
    await list("the new core did not take its sign-in: connect it again");
    return counts;
  }
  counts.imported++;
  // Legacy ran its own Primer, so a hosted Primer's old sign-in the sign-ins step carried to the same account is replaced: the account
  // is this token's alone, in the id map too.
  await ctx.owner.tx((tx) => tx.query("delete from cutover.idmap where workspace_id = $1 and kind = $2 and new_id = $3 and legacy_id <> $4", [ctx.ws, KIND.credential, `${MODULE}/${CARRIED_ACCOUNT}`, TOKEN]));
  await carried(ctx, TOKEN, `${MODULE}/${CARRIED_ACCOUNT}`);
  // Its server starts only once the new core is open, so verification can't read it yet: named, so a refused probe is not a failure,
  // and checked by the sign-in check after open like every connection.
  await carriedNote("carried to this server's own Primer, which starts once the new core is open; its sign-in is checked then");
  return counts;
}

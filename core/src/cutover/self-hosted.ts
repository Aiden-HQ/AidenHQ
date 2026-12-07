import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { serviceName } from "../kinds/index.ts";
import { CARRIED_ACCOUNT } from "./connections.ts";
import { carried, saved } from "./credentials.ts";
import { listed } from "./idmap.ts";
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
  // Legacy never ran its Primer (the module off, or never applied): nothing to point the connection at.
  if (!m || !secret) return counts;
  counts.legacy++;
  const list = (why: string) => ctx.store.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "connection", ref: `${MODULE}/${CARRIED_ACCOUNT}`, why }));
  const svc = m.services?.[SERVICE];
  if (!svc) {
    counts.dropped["no service"] = (counts.dropped["no service"] ?? 0) + 1;
    await list("legacy ran its own Primer, which this release does not: connect your organization's Primer instead");
    return counts;
  }
  const r = await saveIfDiffers(ctx, { kind: "setting", key: "primer_mcp_url" }, `http://${serviceName(MODULE, SERVICE)}:${svc.port}/mcp`);
  if (typeof r === "object") {
    counts.dropped.refused = (counts.dropped.refused ?? 0) + 1;
    await list(`its address could not be set (${"refused" in r ? r.refused : "no such setting"}): connect it again`);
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
  await carried(ctx, TOKEN, `${MODULE}/${CARRIED_ACCOUNT}`);
  return counts;
}

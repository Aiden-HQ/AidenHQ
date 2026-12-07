import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { listed } from "./idmap.ts";
import { VAULT_NAMES } from "./map.ts";
import type { Counts, StepCtx } from "./step.ts";

// The legacy vault map (plan "Legacy store mapping", Task 9): each legacy secret file the new core reads under a known name
// is copied into the new vault, written in place; every other one is listed by name, to be connected again after the
// cutover. Legacy's vault is never changed: the cutover verb hands the import a copy (`--legacy-vault`), removed after.

/** Legacy's Web Push key pair (channel-push kept it in its data dir): the key every carried phone subscribed with. */
export const LEGACY_VAPID = "data/modules/channel-push/push/vapid.json";
const LegacyVapid = z.object({ publicKey: z.string().min(1), privateKey: z.string().min(1) });
/** The new core's Web Push key (the executor's `vapid.json`): legacy's pair plus the subject legacy derived from the owner's email. */
export const Vapid = LegacyVapid.extend({ subject: z.string().min(1) });

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

async function ownerEmail(ctx: StepCtx): Promise<string> {
  const { rows } = await ctx.owner.pool.query("select email from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null", [ctx.ws]);
  if (rows.length !== 1) throw new Error(`vault: the Web Push subject needs the one owner, found ${rows.length}`);
  return z.string().parse(rows[0]?.email);
}

export async function importVault(ctx: StepCtx): Promise<Counts> {
  const dir = ctx.legacyVault;
  const vapid = join(ctx.src.root, LEGACY_VAPID);
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  // The kernel verb always hands the tail its copy of legacy's vault (`--legacy-vault`); a step run without one carries none.
  if (!dir && !existsSync(vapid)) return counts;
  const vault = ctx.vault;
  if (!vault) throw new Error("vault: the tail stage needs the new vault to map legacy's secrets into");
  if (dir && !existsSync(dir)) throw new Error(`vault: the legacy vault copy ${dir} does not exist`);
  const list = (ref: string, why: string) => ctx.store.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "vault", ref, why }));
  for (const name of dir ? files(dir) : []) {
    if (!dir) break;
    counts.legacy++;
    const target = VAULT_NAMES[name];
    if (!target) {
      counts.dropped["connect again"] = (counts.dropped["connect again"] ?? 0) + 1;
      await list(name, "not carried: connect it again after the cutover");
      continue;
    }
    const value = readFileSync(join(dir, name), "utf8").trim();
    const have = vault.get(target);
    if (have === undefined) vault.put(target, value);
    else if (have !== value) await list(name, `kept: the new vault already holds a different ${target}`);
    counts.imported++;
  }
  // The push key pair every carried phone subscribed with: a new one would get every push refused (403).
  if (existsSync(vapid)) {
    counts.legacy++;
    const pair = LegacyVapid.parse(JSON.parse(readFileSync(vapid, "utf8")));
    vault.put("vapid.json", JSON.stringify(Vapid.parse({ ...pair, subject: `mailto:${await ownerEmail(ctx)}` })));
    counts.imported++;
  }
  return counts;
}

// What a cutover carries of the foreign-runtime adapters (Telegram, WhatsApp): one pure plan from the release's `foreign` entries and
// names-only facts of the legacy host, read by the dry run, which prints it, and by the carry, which copies what it names. Legacy ran
// each adapter as one client of the owner's account with its session on disk (`tdlib/` for TDLib, `wa/` for whatsmeow) and, for TDLib,
// the key that opens it in the vault: with both carried, the new adapter starts signed in and the owner pairs nothing again.
import { adaptersOf } from "./compose.ts";
import type { CoreManifest } from "./decide.ts";

/** What the host tells of legacy, names only: whether a path under its data directory exists, and the vault's file names (and nested paths). */
export type AdapterFacts = { dataHas(rel: string): boolean; vaultNames: readonly string[] };

export type AdapterPlan = {
  module: string;
  /** Session folders under legacy's data directory, copied into the adapter's volume. */
  copy: { from: string; entries: string[] } | null;
  /** Generated vault files (a TDLib key) carried under the same name. */
  keys: string[];
  /** Pasted secrets (api_id, api_hash) the sign-ins step carries. */
  secrets: string[];
  not: string[];
};

/** Every adapter the release ships that legacy ran (a session folder, or a key, or a pasted secret to carry); an adapter legacy never had has no plan. */
export function adapterPlans(release: CoreManifest, facts: AdapterFacts): AdapterPlan[] {
  const out: AdapterPlan[] = [];
  for (const a of adaptersOf(release)) {
    if (!a.legacy) continue;
    const have = a.legacy.copy.filter((c) => facts.dataHas(`${a.legacy?.dir}/${c}`));
    const keys = a.generated.filter((g) => facts.vaultNames.includes(g));
    const secrets = a.secrets.filter((s) => facts.vaultNames.includes(s));
    if (!have.length && !keys.length && !secrets.length) continue;
    const plan: AdapterPlan = { module: a.module, copy: null, keys, secrets, not: [] };
    const lost = a.generated.filter((g) => !keys.includes(g));
    if (have.length && lost.length) {
      // A session folder no key opens is carried by nobody: a copy of it would only look paired.
      plan.not.push(`its session: legacy's ${lost.join(", ")} is missing, so the session cannot be opened; pair it again on the board`);
      plan.keys = [];
    } else if (have.length) plan.copy = { from: a.legacy.dir, entries: have };
    else if (a.legacy.copy.length) plan.not.push(`its session: legacy kept none under ${a.legacy.dir}; pair it on the board`);
    for (const s of a.secrets.filter((x) => !secrets.includes(x))) plan.not.push(`${s}: legacy kept no value; paste it on the board`);
    out.push(plan);
  }
  return out;
}

/** One line per adapter, for the dry run and the report: what carries, then what does not and why. */
export function adapterLine(p: AdapterPlan): string {
  const carries = [p.copy ? `its session (${p.copy.entries.join(", ")}) into the adapter's volume` : "", p.keys.length ? `key ${p.keys.join(", ")}` : "", p.secrets.length ? `secrets ${p.secrets.join(", ")}` : ""].filter(Boolean);
  return `${p.module} (adapter): ${carries.length ? `carries ${carries.join("; ")}` : "carries nothing"}${p.not.length ? `. Not carried: ${p.not.join("; ")}` : ""}`;
}

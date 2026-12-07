// What a cutover carries of an official module's own services (legacy's self-hosted Primer: its database and its documents): one pure
// plan from the release's `foreign.<module>.legacy` and names-only facts of the legacy host, printed by the dry run and followed by
// the carry. Each volume legacy kept as a folder of its data directory is copied into the compose volume the release mounts, owned by
// the user its service runs as; the vault files the data was made with (the database's password, the connector's token) go to the new
// vault first, so `provision` never makes different ones. Legacy's folders are only read: a rollback finds them as they were.
import { PROJECT } from "./compose.ts";
import type { CoreManifest } from "./decide.ts";
import { isModuleServices, moduleServicesOf, moduleVolume } from "./module-services.ts";

/** What the host tells of legacy, names only: whether a path under its data directory exists, and the vault's flat file names. */
export type ServiceFacts = { dataHas(rel: string): boolean; vaultNames: readonly string[] };

export type ServicePlan = {
  module: string;
  /** Each legacy folder and the compose volume (`aidenhq_<module>-<name>`) it is copied into, with the owner its files take. */
  volumes: { from: string; volume: string; owner: string }[];
  /** Vault files carried under the same name. */
  secrets: string[];
  not: string[];
};

const UID = "10001:10001";

/** Every module the release says legacy ran services for, with what of it legacy has; a module legacy never ran has no plan. */
export function servicePlans(release: CoreManifest, facts: ServiceFacts): ServicePlan[] {
  const out: ServicePlan[] = [];
  for (const module of Object.keys(release.foreign).sort()) {
    if (!isModuleServices(release.foreign[module])) continue;
    const spec = moduleServicesOf(release, module);
    if (!spec.legacy) continue;
    const volumes = Object.entries(spec.legacy.volumes)
      .filter(([, from]) => facts.dataHas(from))
      .map(([name, from]) => ({ from, volume: `${PROJECT}_${moduleVolume(module, name)}`, owner: spec.owners[name] ?? UID }))
      .sort((a, b) => a.volume.localeCompare(b.volume));
    const secrets = spec.legacy.secrets.filter((s) => facts.vaultNames.includes(s));
    if (!volumes.length && !secrets.length) continue;
    const plan: ServicePlan = { module, volumes, secrets, not: [] };
    const lost = spec.legacy.secrets.filter((s) => !secrets.includes(s));
    // Data whose keys are gone would only look carried: a database no password opens, documents no token reaches.
    if (volumes.length && lost.length) {
      plan.not.push(`its data: legacy's ${lost.join(", ")} is missing, so the carried data could not be opened; it starts empty`);
      plan.volumes = [];
      plan.secrets = [];
    }
    for (const [name, from] of Object.entries(spec.legacy.volumes)) if (!facts.dataHas(from)) plan.not.push(`${name}: legacy kept no ${from}`);
    out.push(plan);
  }
  return out;
}

/** One line per module, for the dry run and the report: what carries, then what does not and why. */
export function serviceLine(p: ServicePlan): string {
  const carries = [p.volumes.length ? `its data (${p.volumes.map((v) => v.from).join(", ")}) into its volumes` : "", p.secrets.length ? `vault files ${p.secrets.join(", ")}` : ""].filter(Boolean);
  return `${p.module} (services): ${carries.length ? `carries ${carries.join("; ")}` : "carries nothing"}${p.not.length ? `. Not carried: ${p.not.join("; ")}` : ""}`;
}

type Exec = (argv: string[]) => Promise<{ code: number; out: string; err: string }>;

/**
 * The plans followed, with legacy stopped: each vault file written into the new vault (in place), then each volume made again whole
 * under the name and labels compose gives it and filled by the release's own Postgres image with no network, legacy's folder mounted
 * read-only. Only a volume a cutover made is replaced: any other of that name is someone's data, and the copy stops on it.
 */
export async function carryServices(d: { exec: Exec; image: string; legacyData: string; legacyVault: { read(name: string): string | null }; vaultWrite(name: string, text: string): Promise<void>; label: string }, plans: ServicePlan[]): Promise<string[]> {
  const ok = async (argv: string[], what: string) => {
    const r = await d.exec(argv);
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
    return r;
  };
  const lines: string[] = [];
  for (const p of plans) {
    for (const name of p.secrets) {
      const value = d.legacyVault.read(name);
      if (value === null) throw new Error(`legacy's vault has no ${name} any more`);
      await d.vaultWrite(name, value);
    }
    for (const v of p.volumes) {
      const have = await d.exec(["docker", "volume", "inspect", "-f", `{{index .Labels "${d.label}"}}`, v.volume]);
      if (have.code === 0 && have.out.trim() !== "1") throw new Error(`${v.volume} already exists and no cutover made it: move its data aside, then run the cutover again`);
      if (have.code === 0) await ok(["docker", "volume", "rm", v.volume], `removing ${v.volume} before copying again`);
      else if (!/no such volume/i.test(have.err)) throw new Error(`reading ${v.volume} failed (exit ${have.code}): ${have.err.trim().slice(0, 200)}`);
      const short = v.volume.slice(PROJECT.length + 1);
      await ok(["docker", "volume", "create", "--label", `com.docker.compose.project=${PROJECT}`, "--label", `com.docker.compose.volume=${short}`, "--label", `${d.label}=1`, v.volume], `making ${v.volume}`);
      const script = 'set -e; cp -a /from/. /to/; chown -R -h "$OWNER" /to';
      await ok(["docker", "run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "sh", "-e", `OWNER=${v.owner}`, "-v", `${d.legacyData}/${v.from}:/from:ro`, "-v", `${v.volume}:/to`, d.image, "-c", script], `copying ${p.module}'s ${v.from}`);
    }
    lines.push(serviceLine(p));
  }
  return lines;
}

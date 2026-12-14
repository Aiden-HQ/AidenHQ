import { isMap, type HostApi } from "@aidenhq/core-sdk";
import { awaitsAdd, readConfig, type Config } from "./config.ts";

/** One of the module's own settings: the value of `settings.read`'s `{ key: { value, rev } }` answer, undefined when unset. */
export async function readSetting(ctx: HostApi, key: string): Promise<unknown> {
  const got = await ctx.host("settings.read", { keys: [key] });
  const row = typeof got === "object" && got !== null && !Array.isArray(got) ? Reflect.get(got, key) : undefined;
  return typeof row === "object" && row !== null ? Reflect.get(row, "value") : undefined;
}

/** The setting's value with the revision it was read at (0 when unset), from one read: a change computed from it names that base. */
export async function readSettingRow(ctx: HostApi, key: string): Promise<{ value: unknown; rev: number }> {
  const got = await ctx.host("settings.read", { keys: [key] });
  const row = typeof got === "object" && got !== null && !Array.isArray(got) ? Reflect.get(got, key) : undefined;
  const rev = typeof row === "object" && row !== null ? Reflect.get(row, "rev") : undefined;
  return { value: typeof row === "object" && row !== null ? Reflect.get(row, "value") : undefined, rev: typeof rev === "number" ? rev : 0 };
}

/** The code_review setting as a config, with the fleet's org (the github module's `github_fleet_org`), whose repos the module adds to it. */
export async function loadConfig(ctx: HostApi): Promise<Config> {
  const got = await ctx.host("settings.read", { keys: ["code_review", "github_fleet_org"] });
  const value = (key: string): unknown => {
    const row = typeof got === "object" && got !== null && !Array.isArray(got) ? Reflect.get(got, key) : undefined;
    return typeof row === "object" && row !== null ? Reflect.get(row, "value") : undefined;
  };
  const org = value("github_fleet_org");
  return readConfig(value("code_review"), typeof org === "string" ? org : "");
}

/**
 * The fleet org's repos among `repos` that the setting doesn't name yet, added to it as default entries (a module save from
 * its own work pass), so every reviewed repo is one the owner sees, tunes and can stop. The config after the save. A refused
 * save is said and the config returned as it was: the work pass goes on, and the feed's next snapshot marks the PRs again.
 */
export async function addFleetRepos(ctx: HostApi, cfg: Config, repos: string[]): Promise<Config> {
  if (!repos.some((r) => awaitsAdd(cfg, r))) return cfg;
  const { value, rev } = await readSettingRow(ctx, "code_review");
  const now = readConfig(value, cfg.fleet);
  const add = [...new Set(repos.map((r) => r.toLowerCase()))].filter((r) => awaitsAdd(now, r));
  if (!add.length) return loadConfig(ctx);
  const doc = isMap(value) ? value : {};
  const listed = Array.isArray(doc.repos) ? doc.repos : [];
  try {
    await ctx.host("settings.save", { changes: [{ key: "code_review", value: { ...doc, repos: [...listed, ...add.map((repo) => ({ repo }))] }, base: rev }] });
  } catch (err) {
    console.error(`code-review: couldn't add ${add.join(", ")} (repos of the fleet's org) to the reviewed repos: ${err instanceof Error ? err.message : String(err)}`);
    return cfg;
  }
  for (const r of add) console.log(`code-review: added ${r}, a repo of the fleet's org, to the reviewed repos`);
  return loadConfig(ctx);
}

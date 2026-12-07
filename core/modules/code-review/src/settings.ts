import type { HostApi } from "@aidenhq/core-sdk";
import { readConfig, type Config } from "./config.ts";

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

/** The code_review setting as a config, with the fleet's org (the github module's `github_fleet_org`): its repos are reviewed with no entry of their own. */
export async function loadConfig(ctx: HostApi): Promise<Config> {
  const got = await ctx.host("settings.read", { keys: ["code_review", "github_fleet_org"] });
  const value = (key: string): unknown => {
    const row = typeof got === "object" && got !== null && !Array.isArray(got) ? Reflect.get(got, key) : undefined;
    return typeof row === "object" && row !== null ? Reflect.get(row, "value") : undefined;
  };
  const org = value("github_fleet_org");
  return readConfig(value("code_review"), typeof org === "string" ? org : "");
}

import type { HostApi } from "@aidenhq/core-sdk";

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

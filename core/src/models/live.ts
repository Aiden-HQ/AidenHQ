import { z } from "zod";
import { ROLES, ModelError, ProviderIdSchema, type Picks, type ProviderId } from "./types.ts";

const Pick = z.object({ model: z.string().min(1), effort: z.string().default("") });
const RolePicks = z.partialRecord(z.enum(ROLES), Pick);
/** The `model_picks` setting as the gateway reads it: per provider, each role's `{ model, effort }`. */
export const ModelPicksSetting = z.record(z.string(), RolePicks);

/**
 * The install's chosen provider and its per-role picks from the `model_provider` and `model_picks` settings, read on
 * every call so a change binds the next one. A malformed value fails the call; it never falls back to another provider.
 * `of`: the picks saved for that provider instead of the chosen one's.
 */
export function activeFromSettings(get: (key: string) => unknown): (of?: ProviderId) => { provider: ProviderId; picks: Partial<Picks> } {
  return (of) => {
    const provider = ProviderIdSchema.safeParse(get("model_provider"));
    if (!provider.success) throw new ModelError("request", "the model_provider setting names no known provider");
    const all = z.record(z.string(), z.unknown()).safeParse(get("model_picks") ?? {});
    const own = RolePicks.safeParse(all.success ? (all.data[of ?? provider.data] ?? {}) : undefined);
    if (!own.success) throw new ModelError("request", `the model_picks setting for ${of ?? provider.data} is malformed`);
    return { provider: provider.data, picks: own.data };
  };
}

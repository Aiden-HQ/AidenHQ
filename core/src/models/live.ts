import { z } from "zod";
import { ROLES, ModelError, type Picks, type ProviderId } from "./types.ts";

const Pick = z.object({ model: z.string().min(1), effort: z.string().default("") });
const RolePicks = z.partialRecord(z.enum(ROLES), Pick);
const Provider = z.enum(["openrouter", "chatgpt", "claude"]);
/** The `model_picks` setting as the gateway reads it: per provider, each role's `{ model, effort }`. */
export const ModelPicksSetting = z.record(z.string(), RolePicks);

/**
 * The install's chosen provider and its per-role picks from the `model_provider` and `model_picks` settings, read on
 * every call so a change binds the next one. A malformed value fails the call; it never falls back to another provider.
 */
export function activeFromSettings(get: (key: string) => unknown): () => { provider: ProviderId; picks: Partial<Picks> } {
  return () => {
    const provider = Provider.safeParse(get("model_provider"));
    if (!provider.success) throw new ModelError("refused", "the model_provider setting names no known provider");
    const all = z.record(z.string(), z.unknown()).safeParse(get("model_picks") ?? {});
    const own = RolePicks.safeParse(all.success ? (all.data[provider.data] ?? {}) : undefined);
    if (!own.success) throw new ModelError("refused", `the model_picks setting for ${provider.data} is malformed`);
    return { provider: provider.data, picks: own.data };
  };
}

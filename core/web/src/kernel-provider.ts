// The model providers' own routes: the priced model list and the OpenRouter key. Their sign-in is a connection's (kernel-connections.ts); the
// provider choice and role picks are settings (kernel-settings.ts).
import { kernel, path, type C, type Of } from "./kernel";

export type ProviderTile = Of<typeof C.Connections>["model"]["providers"][number];
/** A provider's name for prose: the tile's label when the kernel lists it, else its brand name. */
const NAMES: Record<ProviderTile["id"], string> = { openrouter: "OpenRouter", chatgpt: "ChatGPT", claude: "Claude" };
export const providerName = (id: string, tiles: ProviderTile[] = []) => tiles.find((t) => t.id === id)?.label ?? NAMES[id as ProviderTile["id"]] ?? id;

export type ModelCatalog = Of<typeof C.ModelCatalog>;

export const providerApi = {
  /** The active provider's priced models for the model picker; refused `not_ready` until the list loads. */
  models: () => kernel.get<ModelCatalog>("/api/models"),
  // TODO(board-api F): the route arrives with Board API PR F. It never returns the key and answers with the provider's new state.
  saveKey: (id: string, key: string) => kernel.post<unknown>(path`/api/models/providers/${id}/key`, { key }),
};

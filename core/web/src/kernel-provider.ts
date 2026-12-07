// The model providers' sign-in on the kernel's Connections routes: the tiles (state, terms), Connect, the check a device or
// pasted code needs, Disconnect, and the OpenRouter key. The provider choice and role picks are settings (kernel-settings.ts).
import { kernel, path, type C, type Of } from "./kernel";

export type ProviderTile = Of<typeof C.Connections>["model"]["providers"][number];
/** A provider's name for prose: the tile's label when the kernel lists it, else its brand name. */
const NAMES: Record<ProviderTile["id"], string> = { openrouter: "OpenRouter", chatgpt: "ChatGPT", claude: "Claude" };
export const providerName = (id: string, tiles: ProviderTile[] = []) => tiles.find((t) => t.id === id)?.label ?? NAMES[id as ProviderTile["id"]] ?? id;
export type Started = Of<typeof C.ConnectStarted>;
export type Tested = Of<typeof C.ConnectionTested>;

export type ModelCatalog = Of<typeof C.ModelCatalog>;

export const providerApi = {
  /** The active provider's priced models for the model picker; refused `not_ready` until the list loads. */
  models: () => kernel.get<ModelCatalog>("/api/models"),
  read: () => kernel.get<Of<typeof C.Connections>>("/api/connections"),
  connect: (id: string, returnTo = "/#/settings/model") => kernel.post<Started>(path`/api/connections/${id}/connect`, { returnTo }),
  /** Where a sign-in stands; Claude's pasted `code` finishes it. */
  test: (id: string, code?: string) => kernel.post<Tested>(path`/api/connections/${id}/test`, code ? { code } : {}),
  disconnect: (id: string) => kernel.post<Of<typeof C.Disconnected>>(path`/api/connections/${id}/disconnect`),
  // TODO(board-api F): the route arrives with Board API PR F. It never returns the key and answers with the provider's new state.
  saveKey: (id: string, key: string) => kernel.post<unknown>(path`/api/models/providers/${id}/key`, { key }),
};

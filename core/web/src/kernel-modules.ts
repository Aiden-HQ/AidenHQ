// Agents › Modules, Library, Hire and the module pages in the sidebar, on the kernel's Board API.
import { api, type C, type In, type Of, type Output } from "./kernel";

type ModulesList = Output<"GET /api/modules">;
export type ModuleRow = ModulesList["modules"][number];
export type Listing = ModulesList["library"][number];
export type TurnOn = Of<typeof C.ModuleRow>["turnOn"] & {};
export type MarketplaceRow = Of<typeof C.MarketplaceRow>;
export type PageRow = Of<typeof C.PageRow>;
export type ModuleContents = Of<typeof C.ModuleContents>;
export type SecretMaps = Of<typeof C.SecretMaps>;
export type SharePreview = Of<typeof C.SharePreview>;
export type ConsentShown = Of<typeof C.ConsentShown>;

export const modulesApi = {
  list: () => api("GET /api/modules"),
  /** The official modules that fit what is connected now (at most three): the Connections door offers them with Turn on. */
  suggestions: () => api("GET /api/library/suggestions"),
  /** The saved sources, each with its revision (the `base` of a save) and the enabled modules that run from it. Changing one is a save of the `marketplace` subject (settings API). */
  marketplaces: () => api("GET /api/marketplaces"),
  /** A branch or tag of a source's repository (blank: its default branch) as the commit it names now, and that commit's date. Answers 422 `invalid` (a bad address) or `fetch_refused` (it couldn't be read). */
  resolveMarketplace: (url: string, ref?: string, name?: string) => api("POST /api/marketplaces/resolve", { input: { url, ...(ref ? { ref } : {}), ...(name ? { name } : {}) } }),
  pages: () => api("GET /api/pages"),
  /** A teammate's "How to reach" rows: each way people get to it, with the module's own word on its state. */
  reach: (agent: string) => api("GET /api/teammates/:key/reach", { params: { key: agent } }),
  /** A module page's Contents: its connections, routines (with their revisions) and README. */
  contents: (name: string) => api("GET /api/modules/:name/contents", { params: { name } }),
  /** Installs a marketplace listing at its pin and turns it on: a settings revision, so Undo works. */
  install: (marketplace: string, name: string, pin: { url: string; path: string; sha: string }, consent: Record<string, string[]>, also: { name: string; rev: number }[] = []) => api("POST /api/library/install", { input: { marketplace, name, pin, consent, also } }),
  /** What installing the listing at `pin` hands out on this server: its install run and rolled back. Asked when the dialog opens. */
  installConsent: (marketplace: string, name: string, pin: { url: string; path: string; sha: string }) => api("POST /api/library/consent", { input: { marketplace, name, pin } }),
  /** What moving an installed module to `pin` hands out (the lines new against its running pin in `added`). */
  updateConsent: (name: string, pin: { url: string; path: string; sha: string }) => api("POST /api/modules/:name/consent", { params: { name }, input: { pin } }),
  /** Moves an installed module to the commit its marketplace pins now (`ModuleRow.update`), keeping it on or off: a settings revision, so Undo works. */
  update: (name: string, pin: { url: string; path: string; sha: string }, consent: Record<string, string[]>) => api("POST /api/modules/:name/update", { params: { name }, input: { pin, consent } }),
  /** What sharing a local module would send to a public repository and where it lands; nothing is sent. */
  sharePreview: (a: In<typeof C.SharePreviewInput>) => api("POST /api/library/share/preview", { input: a }),
  /** The owner's own save of a preview (the Board's session only): the kernel reads the module again at `source` and refuses a different digest. */
  share: (a: In<typeof C.ShareSave>) => api("POST /api/library/share", { input: a }),
  secretMaps: (page: string) => api("GET /api/pages/:id/secret-maps", { params: { id: page } }),
  /** `values` null clears the key; otherwise it is the whole entry (Set and Replace are the same write). */
  setSecret: (page: string, secret: string, key: string, values: Record<string, string> | null) => api("POST /api/pages/:id/secret-maps", { params: { id: page }, input: { secret, key, values } }),
  tool: (page: string, tool: string, args: Record<string, unknown>, request?: string) => api("POST /api/pages/:id/tools/:tool", { params: { id: page, tool }, input: { arguments: args, ...(request ? { request } : {}) } }),
};

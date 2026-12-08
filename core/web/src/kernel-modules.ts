// Agents › Modules, Library, Hire and the module pages in the sidebar, on the kernel's Board API.
import { kernel, path, type C, type In, type Of } from "./kernel";

export type ModulesList = Of<typeof C.ModulesList>;
export type ModuleRow = ModulesList["modules"][number];
export type Listing = ModulesList["library"][number];
export type MarketplaceRow = Of<typeof C.MarketplaceRow>;
export type PageRow = Of<typeof C.PageRow>;
export type ModuleContents = Of<typeof C.ModuleContents>;
export type SecretMaps = Of<typeof C.SecretMaps>;
export type SharePreview = Of<typeof C.SharePreview>;
type Saved = Of<typeof C.SettingsSaved>;
type Ok = Of<typeof C.Ok>;

export const modulesApi = {
  list: () => kernel.get<ModulesList>("/api/modules"),
  /** The official modules that fit what is connected now (at most three): the Connections door offers them with Turn on. */
  suggestions: () => kernel.get<Of<typeof C.LibrarySuggestions>>("/api/library/suggestions"),
  /** The saved sources, each with its revision (the `base` of a save) and the enabled modules that run from it. Changing one is a save of the `marketplace` subject (settings API). */
  marketplaces: () => kernel.get<Of<typeof C.Marketplaces>>("/api/marketplaces"),
  /** A branch or tag of a source's repository (blank: its default branch) as the commit it names now, and that commit's date. Answers 422 `invalid` (a bad address) or `fetch_refused` (it couldn't be read). */
  resolveMarketplace: (url: string, ref?: string, name?: string) => kernel.post<Of<typeof C.MarketplaceResolved>>("/api/marketplaces/resolve", { url, ...(ref ? { ref } : {}), ...(name ? { name } : {}) } satisfies In<typeof C.MarketplaceResolve>),
  pages: () => kernel.get<Of<typeof C.PagesList>>("/api/pages"),
  /** A teammate's "How to reach" rows: each way people get to it, with the module's own word on its state. */
  reach: (agent: string) => kernel.get<Of<typeof C.TeammateReach>>(path`/api/teammates/${agent}/reach`),
  /** A module page's Contents: its connections, routines (with their revisions) and README. */
  contents: (name: string) => kernel.get<ModuleContents>(path`/api/modules/${name}/contents`),
  /** Installs a marketplace listing at its pin and turns it on: a settings revision, so Undo works. */
  install: (marketplace: string, name: string, pin: { url: string; path: string; sha: string }) => kernel.post<Saved>("/api/library/install", { marketplace, name, pin } satisfies In<typeof C.LibraryInstall>),
  /** Moves an installed module to the commit its marketplace pins now (`ModuleRow.update`), keeping it on or off: a settings revision, so Undo works. */
  update: (name: string, pin: { url: string; path: string; sha: string }) => kernel.post<Saved>(path`/api/modules/${name}/update`, { pin } satisfies In<typeof C.ModuleUpdate>),
  /** What sharing a local module would send to a public repository and where it lands; nothing is sent. */
  sharePreview: (a: In<typeof C.SharePreviewInput>) => kernel.post<SharePreview>("/api/library/share/preview", a),
  /** The owner's own save of a preview (the Board's session only): the kernel reads the module again at `source` and refuses a different digest. */
  share: (a: In<typeof C.ShareSave>) => kernel.post<Of<typeof C.ShareSaved>>("/api/library/share", a),
  secretMaps: (page: string) => kernel.get<SecretMaps>(path`/api/pages/${page}/secret-maps`),
  /** `values` null clears the key; otherwise it is the whole entry (Set and Replace are the same write). */
  setSecret: (page: string, secret: string, key: string, values: Record<string, string> | null) => kernel.post<Ok>(path`/api/pages/${page}/secret-maps`, { secret, key, values } satisfies In<typeof C.SecretMapInput>),
  tool: (page: string, tool: string, args: Record<string, unknown>, request?: string) => kernel.post<Of<typeof C.PageToolAnswer>>(path`/api/pages/${page}/tools/${tool}`, { arguments: args, ...(request ? { request } : {}) } satisfies In<typeof C.PageToolInput>),
};

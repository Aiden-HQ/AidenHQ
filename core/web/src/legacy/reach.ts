// Types the web reads from the legacy board server's reach.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

/** One compiled entry (modules/board/schemas/reach.json); compile adds `module`. */
export interface ReachPoint { id: string; label: string; kind: "app" | "address"; setting: string; secret_map?: string; module: string }

/** `on`: in use; `needs`: set up but not working or not confirmed yet; `off`: not set up. */
export interface ReachRow { id: string; label: string; kind: ReachPoint["kind"]; state: "on" | "needs" | "off"; detail: string; address?: string[]; manage: { module: string; page?: string } }

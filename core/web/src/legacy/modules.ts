// Types the web reads from the legacy board server's modules.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { SettingDef } from "./settings";

export type ModuleState = "core" | "on" | "dependency" | "off";

/** Expanded from the legacy server's schema type (modules.ts). */
export type ModuleRow = { channel?: { transport?: boolean; silent?: boolean; } | undefined; name: string; id: string; title: string; browse: boolean; description: string; agents: string[]; requires: string[]; neededBy: string[]; marketplace: string; tier: string; state: ModuleState; connections: string[]; routines: string[]; apps: string[]; settings: Record<string, SettingDef>; revision: string | null; pinned: string | null; builds: string[]; rebuilt: string | null; source: { url: string; path: string; } | null; setup: string | null; };

// The board's word for what a module brings (`ModuleRow.brings`). Add lists agents, repeating tasks and apps: a package that
// only brings a connection is on Connections, and a part AidenHQ runs on is under Settings.
import type { Brings } from "../../sdk/src/state-names";
import type { ModuleRow } from "./kernel-modules";

export const ADD_KINDS = ["agents", "repeats", "apps"] as const;
export type AddKind = (typeof ADD_KINDS)[number];
export const KIND_WORD: Record<AddKind, string> = { agents: "Agent", repeats: "Repeating task", apps: "App" };
export const KINDS_WORD: Record<AddKind, string> = { agents: "Agents", repeats: "Repeating tasks", apps: "Apps" };

/** A part AidenHQ ships to run on. Anyone else's module with no other kind runs agents of its own. */
export const isSystem = (m: ModuleRow) => m.brings === "system" && m.tier === "official";

/** Add's kind for what `brings`, or undefined when Add doesn't list it. */
export const addKind = (brings: Brings, official: boolean): AddKind | undefined =>
  brings === "connections" ? undefined : brings === "system" ? (official ? undefined : "agents") : brings;

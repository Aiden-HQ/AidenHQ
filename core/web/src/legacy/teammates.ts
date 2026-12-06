// Types the web reads from the legacy board server's teammates.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.
import type { FaceKit } from "@aidenhq/sdk/face-kit";

// ---------------------------------------------------------------------------------------------------------------- hiring
// The hiring list and a teammate's setup (its third-party routines resumed, its module's trial run once). Read from the compiled catalog
// (config/modules.json `teammates`, browse rows included) and config; a selection is always a `ref`, `<id>:<key>`.

/** A teammate's face as the roster draws it: a shipped file, a kit spec, or null (features hashed from the key). */
export type HireFace = { src: string } | { kit: FaceKit } | null;

export interface HireRow {
  key: string; name: string; job: string; sample: string; description: string; department: string;
  /** Its module, and how a module change names that module: `name`, or `name@marketplace` for a third-party one. */
  module: string; id: string;
  /** `<id>:<key>`: the one handle for a selection (two marketplaces may list the same agent key). */
  ref: string;
  marketplace: string; browse: boolean; onTeam: boolean;
  /** Its start was asked for and refused or unfinished (no model yet): setup is still to finish. */
  pending: boolean;
  /** A browse row's face is only ever a checked kit spec, never a file. */
  face: HireFace;
  /** The modules turned on with it. */
  requires: string[];
  /** The setup flows (module names) its module and what it requires still need. */
  connections: string[];
  /** It reads at least one source the owner connects (a module with a setup flow that fills the warehouse) and every such source, among its module and what it requires, is connected. */
  ready: boolean;
}

export type TrialState = "none" | "running" | "done" | "failed";

export interface TrialView { state: TrialState; found: { identifier: string; title: string; labels: string[] }[] }

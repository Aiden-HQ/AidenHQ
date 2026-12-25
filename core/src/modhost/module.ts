import type { Manifest, Tier } from "@aidenhq/core-sdk";

// One module as the loader read it, shared by the registry and the declarations loader.
/** The kernel-owned module that serves the connections the owner adds from the Board (added.ts). */
export const ADDED_MODULE = "connections";

export type LoadedModule = {
  name: string;
  tier: Tier;
  dir: string;
  digest: string;
  manifest: Manifest;
  // The bundled worker code, when the module has any.
  bundle?: string;
  // A local module loaded from its pin: the pin's own `rules/` folder beside its `module/` folder, which decides its agents'
  // instance rules (absent keys: null). Absent for every other module.
  pinnedRulesDir?: string;
  // Named GraphQL query documents (`graphql/<name>.graphql`), checked to hold no mutation or subscription.
  graphql: Map<string, string>;
};

/** The tier table lives with the manifest's tier checks (`@aidenhq/core-sdk`): one table for the SDK and the kernel. [R:core.module-powers] */
export { TIER } from "@aidenhq/core-sdk";

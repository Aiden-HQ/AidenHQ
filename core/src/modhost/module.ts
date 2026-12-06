import type { Manifest, Tier } from "@aidenhq/core-sdk";

// One module as the loader read it, shared by the registry and the declarations loader.
export type LoadedModule = {
  name: string;
  tier: Tier;
  dir: string;
  digest: string;
  manifest: Manifest;
  later: Record<string, unknown>;
  // The bundled worker code, when the module has any.
  bundle?: string;
  // Named GraphQL query documents (`graphql/<name>.graphql`), checked to hold no mutation or subscription.
  graphql: Map<string, string>;
};

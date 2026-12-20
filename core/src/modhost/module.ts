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

/** What each tier may do, in one place: every capability decision reads this table, never `tier === …`. */
export const TIER: Record<Tier, {
  // Its code runs in a worker of its own, never beside another module's.
  ownWorker: boolean;
  // Its bundle is built inside the sandbox (no network, its source read-only), and runs only where untrusted code may.
  buildInSandbox: boolean;
  // A credentialed token call or read POST is planned and sent by the kernel, never on the module's own word that it reads.
  plannedCredentialedCalls: boolean;
  // Its words may reach the owner as a kernel notice (a connection's need, an incident's severity).
  ownerNotices: boolean;
  // Its routines start paused until its Library install resumes them.
  routinesStartPaused: boolean;
  // A connection it declares `attests: true` carries owner authority.
  mayAttest: boolean;
  // A destructive tool's `review: ${settings.x}` follows the owner's setting.
  liveReviewSetting: boolean;
  // Its source may read another module's `compute` connection, and be read as one.
  computeReads: boolean;
}> = {
  official: { ownWorker: false, buildInSandbox: false, plannedCredentialedCalls: false, ownerNotices: true, routinesStartPaused: false, mayAttest: true, liveReviewSetting: true, computeReads: true },
  local: { ownWorker: false, buildInSandbox: false, plannedCredentialedCalls: false, ownerNotices: true, routinesStartPaused: false, mayAttest: false, liveReviewSetting: false, computeReads: true },
  "third-party": { ownWorker: true, buildInSandbox: true, plannedCredentialedCalls: true, ownerNotices: false, routinesStartPaused: true, mayAttest: false, liveReviewSetting: false, computeReads: false },
};

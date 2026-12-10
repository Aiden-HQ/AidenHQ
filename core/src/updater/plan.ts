// The one placement plan for both hosts: what a release runs for a given settings push (its services, their images, environment,
// mounts, aliases and limits; the vault files `provision` makes; the foreign module services held while not loaded). Compose
// writes it as a file (compose.ts renderCompose); Kubernetes renders the same plan as objects (kube/services.ts). Every check a
// release or a module's spec must pass runs here once, for both.
export { planCompose, provisionPlan, RESERVED, type ComposeDoc, type ComposeOpts, type Service } from "./compose.ts";
export { placeModuleServices, vaultFiles, volumeOwners } from "./module-services.ts";

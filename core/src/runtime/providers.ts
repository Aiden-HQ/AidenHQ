import { seedKernelModule } from "../modhost/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { PROVIDER_CONNECTIONS } from "../models/index.ts";
import type { Store } from "../store/index.ts";

// The model providers' connections belong to the kernel: their rows hang off a module row with no folder.
const PROVIDERS_MODULE = "models";
/** Reserves the providers' module and connection names; runs before any module loads, so none can take them. */
export const seedProviders = (store: Store, ws: WorkspaceId) => seedKernelModule(store, ws, PROVIDERS_MODULE, PROVIDER_CONNECTIONS);

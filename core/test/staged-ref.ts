import { createHash } from "node:crypto";

/** Where an agent run's uploaded branch waits for `code.publish`: the one ref the git cache stages it under, per box and branch. */
export const stagedRef = (sandbox: string, branch: string) => `refs/aidenhq/box/${sandbox}/${createHash("sha256").update(branch).digest("hex")}`;

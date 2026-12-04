// A local-only install (codehost-local, no GitHub): an Engineer job's code writes end to end through the kernel's write
// lifecycle, as the in-box `aidenhq` files them (a host-neutral `codehost.<action>`): create a repo, publish a branch as a change
// request, and merge it once its `change` check job's signed receipt passes on the exact head, after the AI reviewer's yes.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../../modules/codehost-local");
// As main.ts tiers them: by the product repo.
export const tiering = { repos: () => ({ product: "acme/aidenhq" }) };

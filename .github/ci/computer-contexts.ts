// The computer image's named build contexts, one "<Dockerfile> <ownerDockerfile> <name> <dir>" line each (find-images.sh), read
// from the checked-out commit's scripts/computers.ts. The one image names them itself, so both Dockerfile columns are its own.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { COMPUTER_CONTEXTS, COMPUTER_DIR } = await import(pathToFileURL(resolve("scripts/computers.ts")).href);
const df = `${COMPUTER_DIR}/Dockerfile`;
for (const [name, dir] of Object.entries(COMPUTER_CONTEXTS)) console.log(`${df} ${df} ${name} ${dir}`);

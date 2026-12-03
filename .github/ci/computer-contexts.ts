// The computer images' named build contexts, one "<Dockerfile> <ownerDockerfile> <name> <dir>" line each (find-images.sh), read
// from the checked-out commit's scripts/computers.ts.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { COMPUTER_CONTEXTS, COMPUTER_IMAGES } = await import(pathToFileURL(resolve("scripts/computers.ts")).href);
const df = (image) => `services/computer/images/${image}/Dockerfile`;
const chain = (image) => { const out = [image]; while (COMPUTER_IMAGES[out.at(-1)] && out.length <= Object.keys(COMPUTER_IMAGES).length) out.push(COMPUTER_IMAGES[out.at(-1)]); return out; };
for (const [owner, dirs] of Object.entries(COMPUTER_CONTEXTS))
  for (const image of Object.keys(COMPUTER_IMAGES))
    if (chain(image).includes(owner)) for (const [name, dir] of Object.entries(dirs)) console.log(`${df(image)} ${df(owner)} ${name} ${dir}`);

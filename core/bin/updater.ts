// aidenhq-updater, compiled with `bun build --compile` into one binary per arch (release-core.yml). Plan p7 Tasks 3-6 add the
// service, install and the owner's verbs on top of core/src/updater.
//   aidenhq-updater selftest [--dir <state dir>]   parse state.json and print the manifest format this binary reads
//   aidenhq-updater cutover --legacy-root <dir> --release <core-…> [--owner <email>] [--rollback] [--dry-run]
//                                                  move a legacy install onto the new core (plan p8 Task 9), or resume or roll back one
import { FORMAT, STATE_DIR, fileStore } from "../src/updater/index.ts";

const [cmd, ...args] = process.argv.slice(2);
const usage = "usage: aidenhq-updater selftest [--dir <state dir>] | cutover --legacy-root <dir> --release <core-…> [--owner <email>] [--rollback] [--dry-run]";
const flag = (name: string) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const v = args[at + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
};

if (cmd === "selftest") {
  await fileStore(flag("--dir") ?? STATE_DIR).read();
  console.log(`aidenhq-updater format ${FORMAT}`);
} else if (cmd === "cutover") {
  const { cutoverCli } = await import("../src/updater/cutover.ts");
  const root = flag("--legacy-root");
  const release = flag("--release");
  if (!root || !release) {
    console.error(usage);
    process.exit(2);
  }
  const owner = flag("--owner");
  process.exit(await cutoverCli({ root, release, ...(owner ? { owner } : {}), rollback: args.includes("--rollback"), dryRun: args.includes("--dry-run") }));
} else {
  console.error(usage);
  process.exit(2);
}

// aidenhq-updater, compiled with `bun build --compile` into one binary per arch (release-core.yml). Plan p7 Tasks 3-6 add the
// service, install and the owner's verbs on top of core/src/updater.
//   aidenhq-updater selftest [--dir <state dir>]   parse state.json and print the manifest format this binary reads
import { FORMAT, STATE_DIR, fileStore } from "../src/updater/index.ts";

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "selftest") {
  const at = args.indexOf("--dir");
  await fileStore(at >= 0 ? (args[at + 1] ?? STATE_DIR) : STATE_DIR).read();
  console.log(`aidenhq-updater format ${FORMAT}`);
} else {
  console.error("usage: aidenhq-updater selftest [--dir <state dir>]");
  process.exit(2);
}

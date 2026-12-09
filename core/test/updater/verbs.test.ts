import { expect, test } from "bun:test";

// The owner's `aidenhq-updater update <release>` prints why it refused (a Refused such as an unpublished release is told the same way) and
// exits non-zero, so a script or a person never reads a refusal as success.
test("an update the updater refuses prints the reason and exits non-zero", async () => {
  const p = Bun.spawn(["bun", `${import.meta.dir}/../../bin/updater.ts`, "update", "../../evil"], { stdout: "pipe", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(1);
  expect(err).toContain("is not a core release name");
});

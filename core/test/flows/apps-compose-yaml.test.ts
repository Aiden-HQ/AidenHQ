import { expect, test } from "bun:test";
import { appImages, launcherBuilds } from "../../src/apps/index.ts";
import type { WorkspaceId } from "../../src/kinds/index.ts";
import type { GitCache } from "../../src/sandbox/index.ts";

// An app's compose file goes through Bun's YAML: anchors and merge keys expand, an alias bomb is refused.
const TIP = "a".repeat(40);
const PINNED = `ghcr.io/example/web@sha256:${"b".repeat(64)}`;
const bomb = (() => {
  let text = "x-a: &a [x,x,x,x,x,x,x,x,x]\n";
  for (let i = 0; i < 9; i++) text += `x-${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(9).fill(`*${String.fromCharCode(97 + i)}`).join(",")}]\n`;
  return text;
})();

const imagesFor = (compose: string) => {
  const git = {
    fetch: async () => {},
    resolve: async () => TIP,
    blob: async (_repo: string, _sha: string, path: string) => (path === "compose.yaml" ? Buffer.from(compose) : "absent"),
  } as unknown as GitCache; // as: the compose path reads only these three of the cache's calls
  const builds = { pull: async (ref: string) => ref } as unknown as ReturnType<typeof launcherBuilds>; // as: a pinned image is only pulled, never built
  return appImages({ ws: "00000000-0000-4000-8000-000000000001" as WorkspaceId, git, builds, buildable: () => true });
};
const app = { name: "web", repo: "example/web" };
const services = (extra: string) => `services:\n  web:\n    image: ${PINNED}\n    <<: *common\n${extra}`;

test("a compose file's anchors and merge keys expand into the service's settings", async () => {
  const text = `x-common: &common\n  environment:\n    A: "1"\n${services("")}`;
  expect(await imagesFor(text).image(app)).toMatchObject({ image: PINNED, sha: TIP, run: { env: { A: "1" } } });
});

test("a compose file that is an alias bomb is refused as YAML, not expanded", async () => {
  const text = `x-common: &common\n  environment:\n    A: "1"\n${services("")}${bomb}`;
  await expect(imagesFor(text).image(app)).rejects.toThrow(/YAML Parse error: Excessive aliasing/);
});

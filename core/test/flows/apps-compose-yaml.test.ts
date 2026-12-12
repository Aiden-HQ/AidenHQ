import { expect, test } from "bun:test";
import { appImages, joinedPulls, launcherBuilds } from "../../src/apps/index.ts";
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
  const builds = {} as ReturnType<typeof launcherBuilds>; // as: a pinned image is only pulled, never built
  return appImages({ ws: "00000000-0000-4000-8000-000000000001" as WorkspaceId, git, builds, pulls: joinedPulls(async (ref: string) => ref), buildable: () => true });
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

test("one pull per image reference while it runs: a second caller joins it, a failure reaches both, and the next call pulls again", async () => {
  const asked: string[] = [];
  let finish!: (v: string) => void, fail!: (e: Error) => void;
  const { pull, pulling } = joinedPulls((ref) => (asked.push(ref), new Promise<string>((ok, no) => ((finish = ok), (fail = no)))));
  const [a, b] = [pull(PINNED), pull(PINNED)];
  expect(pulling(PINNED)).toBe(true);
  finish("sha256:" + "c".repeat(64));
  expect(await Promise.all([a, b])).toEqual(["sha256:" + "c".repeat(64), "sha256:" + "c".repeat(64)]);
  const [c, d] = [pull(PINNED), pull(PINNED)];
  fail(new Error("registry down"));
  await expect(c).rejects.toThrow("registry down");
  await expect(d).rejects.toThrow("registry down");
  expect(asked).toEqual([PINNED, PINNED]);
  expect(pulling(PINNED)).toBe(false);
});

test("a compose service whose image can't be pulled is refused with the launcher's reason", async () => {
  const git = { fetch: async () => {}, resolve: async () => TIP, blob: async (_r: string, _s: string, path: string) => (path === "compose.yaml" ? Buffer.from(`services:\n  web:\n    image: ${PINNED}\n`) : "absent") } as unknown as GitCache; // as: the compose path reads only these three
  const images = appImages({ ws: "00000000-0000-4000-8000-000000000001" as WorkspaceId, git, builds: {} as ReturnType<typeof launcherBuilds>, pulls: joinedPulls(() => Promise.reject(new Error("the launcher refused POST /app-pulls (400)"))), buildable: () => true }); // as: nothing is built
  await expect(images.image(app, undefined, { waitMs: 1000 })).rejects.toThrow(`pulling ${PINNED}: the launcher refused POST /app-pulls (400)`);
});

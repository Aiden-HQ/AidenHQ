import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildable, useReleaseImages } from "../release-images.ts";
import { buildsOnServiceBase, serviceBaseTag, withServiceBase } from "../service-base.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("the service base builds first and the services whose Dockerfile declares it name it as their base", () => {
  const chains = buildable(root);
  assert.deepEqual(chains[0]!.map((i) => [i.name, i.shared]), [["service-base", true]]);
  const onBase = chains.flat().filter((i) => i.base === "service-base");
  assert.ok(onBase.length > 20);
  for (const i of onBase) assert.ok(buildsOnServiceBase(i.context, i.dockerfile), `${i.name} names the base but its Dockerfile doesn't declare it`);
  for (const i of chains.flat().filter((i) => i.name !== "service-base" && !i.base)) assert.ok(!buildsOnServiceBase(i.context, i.dockerfile), `${i.name} builds on the base but its chain doesn't say so`);
  assert.match(serviceBaseTag(root), /^aidenhq\/service-base:[0-9a-f]{12}$/);
});

test("a built service on the base gets its tag as BASE, the root compose's through an override, and a release image still replaces the build", () => {
  const BASE = serviceBaseTag(root);
  const rootServices = { board: { build: "./services/board", image: "aidenhq/board:local" }, paperclip: { build: "./services/paperclip", image: "aidenhq/paperclip:local" } };
  const out = withServiceBase({ gate: { build: "./modules/apps-platform/gate" }, board: { environment: { A: "1" } } }, rootServices, root);
  assert.deepEqual(out.gate, { build: { context: "./modules/apps-platform/gate", args: { BASE } } });
  assert.deepEqual(out.board, { environment: { A: "1" }, build: { context: "./services/board", args: { BASE } } });
  assert.equal(out.paperclip, undefined, "paperclip isn't on the base");
  const board = `ghcr.io/aiden-hq/board@sha256:${"a".repeat(64)}`;
  const released = useReleaseImages({ services: out }, { services: rootServices }, { board }).services as Record<string, { image?: string; build?: { args?: unknown } }>;
  assert.equal(released.board!.image, board);
  assert.deepEqual(released.gate!.build!.args, { BASE }, "a service the release doesn't name still builds on the base");
});

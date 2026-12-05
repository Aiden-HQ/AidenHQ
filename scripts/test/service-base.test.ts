import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildable } from "../release-images.ts";
import { buildsOnServiceBase, serviceBaseTag } from "../service-base.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("the service base builds first and the services whose Dockerfile declares it name it as their base", () => {
  const chains = buildable(root);
  assert.deepEqual(chains[0]!.map((i) => [i.name, i.shared]), [["service-base", true]]);
  const onBase = chains.flat().filter((i) => i.base === "service-base");
  assert.ok(onBase.length > 20);
  for (const i of onBase) assert.ok(buildsOnServiceBase(i.context), `${i.name} names the base but its Dockerfile doesn't declare it`);
  for (const i of chains.flat().filter((i) => i.name !== "service-base" && !i.base && !i.dockerfile)) assert.ok(!buildsOnServiceBase(i.context), `${i.name} builds on the base but its chain doesn't say so`);
  assert.match(serviceBaseTag(root), /^aidenhq\/service-base:[0-9a-f]{12}$/);
});

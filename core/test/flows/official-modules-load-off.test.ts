import { test } from "bun:test";
import { expectLoadsWithout, SOURCES } from "../official-load.ts";

// Each run boots its own full load (some sixty modules), so this file is its own CI shard unit apart from the whole-set one.
// One module off must never refuse another: only what requires it, or needs a connection only it provides, may refuse.
test.each([
  ["microsoft", ["microsoft"]],
  ["every source", SOURCES],
])("no module is refused with %s off, and Intake and the chief of staff run", (_name, off) => expectLoadsWithout(off), 300_000);

import { test } from "bun:test";
import { expectLoadsWithout } from "../official-load.ts";

// One module off must never refuse another: only what requires it, or needs a connection only it provides, may refuse.
test("no module is refused with microsoft off, and Intake and the chief of staff run", () => expectLoadsWithout(["microsoft"]), 300_000);

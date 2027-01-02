import { test } from "bun:test";
import { expectLoadsWithout } from "../official-load.ts";

// The code agent is any agent (the `code_agent` setting): no module requires the Engineer's, and no skill list names its skills.
test("no module is refused with engineering off, and Intake and the chief of staff run", () => expectLoadsWithout(["engineering"]), 300_000);

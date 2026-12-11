// Loads the real grading module beside a stand-in for the chief of staff, whom the grader reports to.
import { CHIEF_OF_STAFF, moduleWorld } from "../../../test/module-world.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";

export const gradingWorld = (): Promise<HostWorld> => moduleWorld({ module: "grading", stubs: { "chief-of-staff": CHIEF_OF_STAFF } });

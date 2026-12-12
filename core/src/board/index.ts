export { providerReadiness } from "./connections.ts";
export { firstRunRoutes, issueSetupLink } from "./firstrun.ts";
export { declsOf, setupArgs, setupFlows } from "./setup.ts";
export { type BoardOpts, type OwnerUpdates } from "./start.ts";
export { todayPort } from "./today.ts"; // test seam: the Today pass has no clock or tick seam in production (60 s timer, Date.now); its refresh and day-end tests inject both
export { publishAppCode, type OwnerWrite } from "./app-publish.ts"; // test seam: the real route needs a github module, a vendor fake and a code host that opens pull requests
export { boardPart, type BoardPart } from "./part.ts";

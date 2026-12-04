import { expect, it } from "bun:test";
import { matching, openBuilds } from "../../web/src/apps-model";
import type { AppRow, BuildRow } from "../../web/src/types";

const app = (name: string, title?: string) => ({ name, title, healthy: true, state: "running" }) as AppRow;
const build = (name: string, title: string, stage: BuildRow["stage"]) => ({ name, title, task: "WOR-1", builder: "fleet", stage, updated_at: 0 }) as BuildRow;

it("the bar opens what its text names, by name or title, and offers a new build only when it names nothing", () => {
  const apps = [app("roadmap", "Roadmap Keeper"), app("warehouse")];
  const builds = [build("velocity-tracker", "Velocity tracker", "design")];
  expect(matching("keeper", apps, builds)).toEqual([{ name: "roadmap", title: "Roadmap Keeper" }]);
  expect(matching("VELOCITY", apps, builds).map((m) => m.name)).toEqual(["velocity-tracker"]);
  expect(matching("ware", apps, builds)).toEqual([{ name: "warehouse", title: "Warehouse" }]);
  expect(matching("an expense tracker", apps, builds)).toEqual([]);
  expect(matching("  ", apps, builds)).toEqual([]);
  // An exact name or title opens before a partial one, whichever list it is in.
  expect(matching("roadmap", apps, [build("roadmap-archive", "Roadmap archive", "plan")])[0]!.name).toBe("roadmap");
  // A finished build is its app's card; a change to a running app is the build's.
  expect(openBuilds([app("velocity-tracker")], [build("velocity-tracker", "Velocity tracker", "live")])).toEqual([]);
  expect(openBuilds([app("roadmap")], [build("roadmap", "Roadmap Keeper", "plan")]).length).toBe(1);
});

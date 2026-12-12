import { expect, test } from "bun:test";
import { migrate, setCore } from "./index.ts";

const OLD = `# A module written for module API 2.
protocol: 2
version: 1.2.0
core: ^2.4.0
name: demo
title: Demo
description: A demo.
connections:
  demo:
    transport: { kind: worker }
    tools:
      read:
        - list
        # Only by name.
        - secret_list
      named: [secret_list]
settings:
  mode:
    title: Mode
    editable: true # nothing read it
routines:
  daily:
    title: Daily
    agent: demo-bot
    description: Runs daily.
    wake: live
    webhook: true
`;

test("a module API 2 manifest is rewritten to module API 3, keeping its comments, and a second run changes nothing", () => {
  const once = migrate(OLD, "^3.0.0");
  expect(once.applied).toEqual(["named-implies-read", "dead-keys"]);
  expect(once.src).toBe(`# A module written for module API 2.
protocol: 2
version: 1.2.0
core: ^3.0.0
name: demo
title: Demo
description: A demo.
connections:
  demo:
    transport: { kind: worker }
    tools:
      read:
        - list
      named: [secret_list]
settings:
  mode:
    title: Mode
routines:
  daily:
    title: Daily
    agent: demo-bot
    description: Runs daily.
`);
  expect(migrate(once.src, "^3.0.0")).toEqual({ src: once.src, applied: [] });
});

test("a manifest that names no version or core range gets both, after protocol", () => {
  expect(setCore("protocol: 2\nname: demo\n", "^2.0.0 || ^3.0.0")).toBe("protocol: 2\nversion: 1.0.0\ncore: ^2.0.0 || ^3.0.0\nname: demo\n");
  expect(setCore("protocol: 2\nversion: 2.0.0\nname: demo\n", "^3.0.0")).toBe("protocol: 2\nversion: 2.0.0\ncore: ^3.0.0\nname: demo\n");
});

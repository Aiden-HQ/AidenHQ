// The Slack setup text names its page's real title, "Aiden's Slack bot": no "Slack with Aiden's bot" is left in the Slack
// setup copy (module.yaml, the dev mock and the setup guide), which is what the status line used to send the owner looking for.
import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (p: string) => readFileSync(join(import.meta.dirname, "../../..", p), "utf8");

it("Slack's setup text names Aiden's Slack bot", () => {
  for (const file of ["modules/slack/module.yaml", "services/board/web/dev/mock-api.ts", "docs/setup.md"]) {
    const text = read(file);
    expect(text).not.toContain("Slack with Aiden's bot");
    if (file !== "docs/setup.md") expect(text).toContain("Aiden's Slack bot");
  }
  const module = read("modules/slack/module.yaml");
  expect(module).toContain("#/setup/slack?path=advanced, Aiden's Slack bot");
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCompose } from "../../src/apps/app-compose.ts";
import { moduleMigrations } from "../../src/lifecycle/index.ts";

// Every kernel manifest and compose file goes through Bun's YAML: an alias bomb is refused, anchors and merge keys expand.
const bomb = (() => {
  let text = "a: &a [x,x,x,x,x,x,x,x,x]\n";
  let prev = "a";
  for (let i = 0; i < 9; i++) {
    const name = String.fromCharCode(98 + i);
    text += `${name}: &${name} [${Array(9).fill(`*${prev}`).join(",")}]\n`;
    prev = name;
  }
  return text;
})();

test("an alias bomb in a module manifest or an app's compose file is refused, not expanded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-yaml-"));
  try {
    mkdirSync(join(dir, "m"), { recursive: true });
    writeFileSync(join(dir, "m", "manifest.yaml"), bomb);
    expect(() => moduleMigrations(dir)).toThrow();
    await expect(parseCompose(bomb, "apps/x", async () => undefined)).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an app's compose file expands anchors and merge keys", async () => {
  const text = "x-common: &common\n  restart: unless-stopped\n  environment:\n    A: \"1\"\nservices:\n  web:\n    <<: *common\n    build: .\n    ports: [\"8080:80\"]\n";
  const c = await parseCompose(text, "apps/x", async () => undefined);
  expect(c.main.run.env).toMatchObject({ A: "1" });
});

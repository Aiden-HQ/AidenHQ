// Every address the board's own text links to (a `#/…` literal in web/src) opens a page: a link to a page the port never
// built (or moved) falls to Home silently, which is how a dropped page goes unnoticed. [R:code.seam-tests]
import { afterEach, describe, expect, it } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRoute } from "../src/App";
import { unmountApp } from "./app-fixture";

afterEach(unmountApp);

// A `#/` literal opening a string; a ${…} template expression inside counts as one piece.
const LINK = /["'`]#\/((?:\$\{[^}]*\}|[^"'`\s<>)\\])*)/g;
const SRC = join(import.meta.dir, "../src");
const SAMPLE = "a1b2c3d4e5f6a7b8";
// Run and approval addresses carry a typed id.
const IDS: [string, string][] = [["r/", `j-${SAMPLE}`], ["approvals/", `k-${SAMPLE}`]];

function links(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of new Glob("**/*.{ts,tsx}").scanSync(SRC)) {
    const text = readFileSync(join(SRC, file), "utf8");
    for (const m of text.matchAll(LINK)) {
      const raw = m[1]!;
      // A link built by a template: each ${…} stands for a key, an id or a name.
      const typed = IDS.find(([prefix]) => raw.startsWith(`${prefix}\${`));
      const path = raw.replace(/(\$\{[^}]*\})+/g, typed?.[1] ?? SAMPLE);
      // A bare prefix ("#/agents/" + key) or a bare placeholder says nothing about the page.
      // A category or sub-path made only of placeholders names no page to check; "…" is prose.
      if (path.includes("…") || path === `settings/${SAMPLE}`) continue;
      if (path.includes("{") || path.includes("}") || path.endsWith("/") || path === SAMPLE) continue;
      found.set(path, file);
    }
  }
  return found;
}

describe("board links", () => {
  it("every #/ address in the board's text opens a page", () => {
    const dead: string[] = [];
    const all = links();
    expect(all.size).toBeGreaterThan(20);
    for (const [path, file] of all) {
      if (path === "" || path === "/") continue;
      location.hash = `#/${path}`;
      const route = parseRoute();
      // A settings address naming no page of Settings opens the front page, a link to a page that isn't there.
      // An approval card address is Home with that card opened: a page, not a miss.
      if ((route.kind === "home" && !route.card) || (route.kind === "settings" && path.startsWith("settings/") && route.cat === null)) dead.push(`#/${path} (${file})`);
    }
    expect(dead).toEqual([]);
  });
});

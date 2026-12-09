// Every address the board's own text links to (a `#/…` literal in web/src) opens a page: a link to a page the port never
// built (or moved) falls to Home silently, which is how a dropped page goes unnoticed. [R:code.seam-tests]
import { afterEach, describe, expect, it } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { parseRoute } from "../src/App";
import { unmountApp } from "./app-fixture";

afterEach(unmountApp);

const LINK = /["'`]#\/([A-Za-z0-9_\-/.${}?=&:%@]*)/g;
const SAMPLE = "a1b2c3d4e5f6a7b8";
// Run and approval addresses carry a typed id.
const IDS: [string, string][] = [["r/", `j-${SAMPLE}`], ["approvals/", `k-${SAMPLE}`]];

function links(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of new Glob("src/**/*.{ts,tsx}").scanSync(".")) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(LINK)) {
      const raw = m[1]!;
      // A link built by a template: each ${…} stands for a key, an id or a name.
      const typed = IDS.find(([prefix]) => raw.startsWith(`${prefix}\${`));
      const path = raw.replace(/\$\{[^}]*\}/g, typed?.[1] ?? SAMPLE);
      // A bare prefix ("#/agents/" + key) or a bare placeholder says nothing about the page.
      if (path.includes("{") || path.includes("}") || path.endsWith("/") || path === SAMPLE) continue;
      found.set(path, file);
    }
  }
  return found;
}

describe("board links", () => {
  it("every #/ address in the board's text opens a page", () => {
    const dead: string[] = [];
    for (const [path, file] of links()) {
      if (path === "" || path === "/") continue;
      location.hash = `#/${path}`;
      if (parseRoute().kind === "home") dead.push(`#/${path} (${file})`);
    }
    expect(dead).toEqual([]);
  });
});

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { guideText } from "../../src/board/index.ts";

const MODULES = fileURLToPath(new URL("../../modules", import.meta.url));

// `build_guide` is assembled from the product's files: a moved file or a renamed heading must fail here, not serve an empty section.
for (const kind of ["app", "teammate"] as const) {
  test(`the ${kind} guide resolves every source to non-empty text`, () => {
    const g = guideText(MODULES, kind);
    if ("missing" in g) throw new Error(`the ${kind} guide misses ${g.missing.join(", ")}`);
    const sources = g.text.split("\n---\n\n# Source: ").slice(1);
    expect(sources.length).toBeGreaterThan(2);
    for (const s of sources) expect(s.split("\n\n").slice(1).join("\n\n").trim().length, s.split("\n")[0]).toBeGreaterThan(40);
  });
}

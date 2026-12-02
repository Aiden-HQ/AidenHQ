import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "bun:test";

// Settings in the top bar must stay reachable by eye: between 861 and 1180px the phone's bottom bar is gone, and once the
// gear is hidden at ≤1180px a bare 32px hit area left no visible label. This reads web/src/shell.css and Shell.tsx the way
// chat-bubble-text-size.test.ts reads styles.css: the base rule shows the label beside the gear, and inside the 1180px media
// query only the gear is hidden.
const web = join(import.meta.dirname, "../web/src");
const shell = readFileSync(join(web, "shell.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tsx = readFileSync(join(web, "Shell.tsx"), "utf8");

type Rule = { context: string; selector: string; body: string };
function parse(css: string): Rule[] {
  const rules: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "{") {
      stack.push(css.slice(start, i).trim());
      start = i + 1;
    } else if (css[i] === "}") {
      const head = stack.pop() as string;
      const body = css.slice(start, i).trim();
      if (head && !head.startsWith("@")) rules.push({ context: stack.filter((s) => s.startsWith("@")).join(" "), selector: head, body });
      start = i + 1;
    } else if (css[i] === ";" && stack.length === 0) {
      start = i + 1;
    }
  }
  return rules;
}
const rules = parse(shell);
const narrowRules = rules.filter((r) => r.context.includes("max-width: 1180px"));
const wideRules = rules.filter((r) => !r.context.includes("max-width:"));
const displayOf = (list: Rule[], selector: string) => list.find((r) => r.selector === selector)?.body.match(/(?:^|;)\s*display:\s*([^;]+);/)?.[1];

it("renders the Settings label in the link, after the gear", () => {
  const link = tsx.slice(tsx.indexOf('className={`tn-icon tn-settings'), tsx.indexOf("</a>", tsx.indexOf('className={`tn-icon tn-settings')));
  expect(link).toContain('<span className="tn-settings-label">Settings</span>');
  expect(link.indexOf("<Icon")).toBeGreaterThanOrEqual(0);
  expect(link.indexOf("<Icon")).toBeLessThan(link.indexOf("tn-settings-label"));
  // The alert dot and the accessible name stay as they were.
  expect(link).toContain("aria-label=\"Settings\"");
  expect(link).toContain("tn-dot");
});

it("shows the label beside the gear above 1180px", () => {
  const label = wideRules.find((r) => r.selector === ".tn-settings .tn-settings-label");
  expect(label).toBeDefined();
  expect(displayOf(wideRules, ".tn-settings .tn-settings-label") ?? "inline").not.toBe("none");
  expect(displayOf(wideRules, ".tn-settings > svg") ?? "inline-grid").not.toBe("none");
  expect(wideRules.find((r) => r.selector === ".tn-settings")?.body).toContain("gap: 7px");
});

it("hides only the gear at ≤1180px and keeps the label", () => {
  expect(displayOf(narrowRules, ".tn-settings > svg")).toBe("none");
  const hiddenLabel = narrowRules.filter((r) => (r.selector === ".tn-settings" || r.selector === ".tn-settings-label" || r.selector === ".tn-settings .tn-settings-label") && /display:\s*none/.test(r.body));
  expect(hiddenLabel).toEqual([]);
  const settings = narrowRules.find((r) => r.selector === ".tn-settings");
  expect(settings?.body).toContain("padding: 0 10px");
  const base = wideRules.find((r) => r.selector === ".tn-settings");
  expect(base?.body).toContain("font-size: var(--text-md)");
  expect(base?.body).toContain("font-weight: 500");
});

it("keeps the alert dot visible in both forms, clearing the width", () => {
  const dot = rules.filter((r) => r.selector === ".tn-settings .tn-dot");
  expect(dot.length).toBeGreaterThan(0);
  for (const rule of dot) expect(rule.body).not.toContain("display: none");
  expect(narrowRules.find((r) => r.selector === ".tn-settings .tn-dot")?.body).toContain("right: 4px");
});

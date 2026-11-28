import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "bun:test";

// Message text reads at the conversation's body size whatever the viewport: `.msg .bubble` must not be stepped up inside a
// media query (a >=1600px rule once did, which also widened the narrow Ask Aiden panel that renders the same bubbles). And a
// heading inside a message must not outgrow the prose around it. Both are CSS text nothing renders here, so this reads
// web/src/styles.css the way phone-header-scope.test.ts does and resolves every size a bubble sets against --text-body.
const web = join(import.meta.dirname, "../web/src");
const styles = readFileSync(join(web, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = readFileSync(join(web, "ui/tokens.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { context: string; selector: string; body: string };
/** Every declaration block, with the at-rules around it, from one pass over the file (media queries included). */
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
const rules = parse(styles);
const tokenValue = (name: string): string | undefined => {
  const found = tokens.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1];
  return found?.trim();
};
/** A length's largest computed value in px: clamp() takes its upper bound. */
function px(value: string | undefined): number | null {
  if (!value) return null;
  const v = value.trim();
  const token = v.match(/^var\((--[\w-]+)\)$/);
  if (token?.[1]) return px(tokenValue(token[1]));
  const clamp = v.match(/^clamp\(([^,]+),([^,]+),([^)]+)\)$/);
  if (clamp) {
    const bounds = [clamp[1] as string, clamp[2] as string, clamp[3] as string].map(px).filter((n): n is number => n !== null);
    return bounds.length ? Math.max(...bounds) : null;
  }
  const pixels = v.match(/^(-?\d*\.?\d+)px$/);
  if (pixels) return Number(pixels[1]);
  const em = v.match(/^(-?\d*\.?\d+)em$/);
  return em ? Number(em[1]) * 1000 : null;
}
/** A size as a multiple of the conversation body size, so 1em and var(--text-body) both read as 1. */
const bodyUnits = (value: string | undefined) => {
  if (!value) return null;
  const em = value.trim().match(/^(-?\d*\.?\d+)em$/);
  if (em) return Number(em[1]);
  const size = px(value);
  return size === null ? null : size / (px(tokenValue("--text-body")) as number);
};
const declaredSize = (rule: Rule) => rule.body.match(/(?:^|;)\s*(?:font-size|font):\s*([^;]+);/)?.[1];

const bodyRule = rules.find((r) => r.selector === ".msg .bubble");

it("finds the message bubble's base size", () => {
  expect(declaredSize(bodyRule as Rule)).toBe("var(--text-body)");
  expect(px(tokenValue("--text-body"))).toBe(14);
});

it("sets no message bubble font size above the conversation body size", () => {
  const bubbleRules = rules.filter((r) => /\.msg \.bubble(?![.\w-])/.test(r.selector) && declaredSize(r));
  expect(bubbleRules.length).toBeGreaterThan(0);
  const oversized = bubbleRules
    .map((r) => ({ where: `${r.context} ${r.selector}`, size: declaredSize(r) as string, em: bodyUnits(declaredSize(r)) }))
    .filter((r) => r.em !== null && (r.em as number) > 1);
  expect(oversized).toEqual([]);
});

it("caps h1 and h2 inside a message at the message text size", () => {
  for (const level of ["h1", "h2"]) {
    const heading = rules.filter((r) => r.selector.includes(`.msg .bubble .md ${level}`) && declaredSize(r));
    expect({ level, size: heading.map((r) => declaredSize(r)) }).toEqual({ level, size: ["1em"] });
  }
});

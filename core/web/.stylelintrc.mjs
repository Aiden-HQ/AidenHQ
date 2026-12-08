// Keeps the board's CSS on its design tokens (src/ui/tokens.css): colours and font sizes come from there. The token file is the
// one place raw values live.
const tokens = "Use a token from src/ui/tokens.css (add one there if none fits), so both themes and the type scale stay in one place."

export default {
  rules: {
    "color-no-hex": [true, { message: tokens }],
    "function-disallowed-list": [["rgb", "rgba", "hsl", "hsla"], { message: tokens }],
    "declaration-property-unit-disallowed-list": [{ "font-size": ["px"], font: ["px"] }, { message: tokens }],
  },
  overrides: [{ files: ["src/ui/tokens.css"], rules: { "color-no-hex": null, "function-disallowed-list": null, "declaration-property-unit-disallowed-list": null } }],
}

import { expect, test } from "bun:test";
import { recipeBlock } from "../../src/modhost/api3/recipe.ts";

const OLD = `name: digest
requires:
  - chief-of-staff
# A recipe.
kind: recipe
needs:
  - github
uses:
  github:
    - github_search_issues
  core: [notify]
group: code
settings:
  repos: { type: array, default: [] }
# What it sends.
sample: "**4 pull requests need you.**"
web_search: true
routines:
  digest: { agent: assistant, title: Digest, description: Read. }
`;
const NEW = `name: digest
requires:
  - chief-of-staff
# A recipe.
recipe:
  needs:
    - github
  uses:
    github:
      - github_search_issues
    core: [notify]
  web_search: true
  group: code
  # What it sends.
  sample: "**4 pull requests need you.**"
settings:
  repos: { type: array, default: [] }
routines:
  digest: { agent: assistant, title: Digest, description: Read. }
`;

test("kind: recipe and its keys become one recipe block where kind was, comments kept; a second run changes nothing", () => {
  expect(recipeBlock.run(OLD)).toBe(NEW);
  expect(recipeBlock.run(NEW)).toBe(NEW);
});

test("a module that is no recipe is left as is, its routines' own needs and uses too", () => {
  const src = "name: m\nroutines:\n  r:\n    needs: [github]\n    uses: { core: [notify] }\n";
  expect(recipeBlock.run(src)).toBe(src);
});

// Repo-wide lint rules, run by `bun run lint` at the product root (.oxlintrc.json). Each rule is a list of selectors with a
// message that says how to fix it. The board's and the app starter's own plugins add their UI rules on top (their lint scripts).
const restricted = (selectors) => ({
  meta: { type: "problem", schema: [] },
  create: (context) => Object.fromEntries(selectors.map(({ selector, message }) => [selector, (node) => context.report({ node, message })])),
})

const suite = "CallExpression[callee.name=/^(test|it|describe|suite)$/]"
const suiteMember = "CallExpression[callee.object.name=/^(test|it|describe|suite)$/]"
const testEnvName = "/^(NODE_ENV|BUN_TEST|VITEST|JEST_WORKER_ID|NODE_TEST_CONTEXT)$/"
const legacyName = "/(^|_)(legacy|compat|fallback|until)|(Legacy|Compat|Fallback|Until)/i"

const rules = {
  "no-disabled-tests": restricted([
    // `test.skip(condition, reason)` inside a body (Playwright) decides at run time and passes; a title as the first argument disables the test.
    { selector: `${suiteMember}[callee.property.name=/^(skip|todo|failing)$/]:matches([arguments.0.type='Literal'], [arguments.0.type='TemplateLiteral'])`, message: "Run the test or delete it: a skipped or todo test proves nothing." },
    { selector: `${suiteMember}[callee.property.name='only']`, message: "Remove `only`: it hides every other test in the file." },
    { selector: "CallExpression[callee.name=/^(xit|xtest|xdescribe)$/]", message: "Run the test or delete it: a skipped test proves nothing." },
    { selector: `${suite} > ObjectExpression > Property[key.name=/^(skip|only|todo)$/][value.type=/^(Literal)$/]:not([value.value=false])`, message: "Run the test or delete it: a skipped, todo or focused test proves nothing." },
  ]),
  "no-test-retries": restricted([
    { selector: `${suite} > ObjectExpression > Property[key.name=/^(retry|retries|repeats)$/]`, message: "Fix the flaky test or delete it: a retry hides the failure, and CI never re-runs a test." },
    { selector: "CallExpression[callee.object.name=/^(jest|vi)$/][callee.property.name='retryTimes']", message: "Fix the flaky test or delete it: a retry hides the failure, and CI never re-runs a test." },
  ]),
  "no-test-env": restricted([
    { selector: `MemberExpression[computed=false][property.name=${testEnvName}]`, message: "Production code does not ask whether it runs under a test: inject the dependency or take a setting, and let the test pass its own." },
    { selector: `MemberExpression[computed=true][property.value=${testEnvName}]`, message: "Production code does not ask whether it runs under a test: inject the dependency or take a setting, and let the test pass its own." },
  ]),
  "no-legacy-names": restricted([
    ...["VariableDeclarator > Identifier.id", "FunctionDeclaration > Identifier.id", "MethodDefinition > Identifier.key", "PropertyDefinition > Identifier.key", "Property > Identifier.key", "TSPropertySignature > Identifier.key", "TSTypeAliasDeclaration > Identifier.id", "TSInterfaceDeclaration > Identifier.id"]
      .map((where) => ({ selector: `${where}[name=${legacyName}]`, message: "A name with legacy, compat, fallback or until marks a second path or a transition: delete the old path (one way), or name what the code does." })),
  ]),
  // The convention is an upper-case marker at the start of a comment; prose that says "todo" (a status) is fine.
  "no-todo-comments": {
    meta: { type: "problem", schema: [] },
    create: (context) => ({
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (/^[\s*]*(TODO|FIXME)\b/.test(comment.value)) context.report({ loc: comment.loc, message: "Do it now, or file an issue and delete the comment: a TODO in code is never done." });
        }
      },
    }),
  },
}

export default { meta: { name: "aidenhq" }, rules }

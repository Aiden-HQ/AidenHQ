// Repo-wide lint rules, run by `bun run lint` at the product root (.oxlintrc.json). Each message says how to fix the code. The
// board's and the app starter's own plugins add their UI rules on top (their lint scripts).
const restricted = (selectors) => ({
  meta: { type: "problem", schema: [] },
  create: (context) => Object.fromEntries(selectors.map(({ selector, message }) => [selector, (node) => context.report({ node, message })])),
})

// A call of a test function or any chain on it: test(...), test.skip(...), test.concurrent.only(...), test.each(cases)(...).
const suiteNames = new Set(["test", "it", "describe", "suite"])
const rootOf = (callee) => {
  for (let c = callee; c; c = c.object ?? c.callee) if (c.type === "Identifier") return c.name
}
const isSuiteCall = (node) => suiteNames.has(rootOf(node.callee))
const optionKeys = (node, keys) => node.arguments.filter((a) => a.type === "ObjectExpression").flatMap((o) => o.properties)
  .filter((p) => p.type === "Property" && keys.has(p.key?.name ?? p.key?.value))
const suiteRule = (check) => ({ meta: { type: "problem", schema: [] }, create: (context) => ({ CallExpression: (node) => check(node, (message, at = node) => context.report({ node: at, message })) }) })

const testEnvName = "/^(NODE_ENV|BUN_TEST|VITEST|JEST_WORKER_ID|NODE_TEST_CONTEXT)$/"
// process.env.X, Bun.env.X, import.meta.env.X and a local `env` object, read by member or by destructuring.
const envObject = "[object.property.name='env'], [object.name='env']"
const legacyName = "/(^|_)(legacy|compat|fallback|until)|(Legacy|Compat|Fallback|Until)/i"

const rules = {
  "no-disabled-tests": suiteRule((node, report) => {
    const name = node.callee.property?.name
    // `test.skip(condition, reason)` inside a body (Playwright) decides at run time and passes; a title as the first argument disables the test.
    if (isSuiteCall(node) && /^(skip|todo|failing)$/.test(name) && ["Literal", "TemplateLiteral"].includes(node.arguments[0]?.type)) report("Run the test or delete it: a skipped or todo test proves nothing.")
    if (isSuiteCall(node) && name === "only") report("Remove `only`: it hides every other test in the file.")
    if (/^(xit|xtest|xdescribe)$/.test(node.callee.name)) report("Run the test or delete it: a skipped test proves nothing.")
    if (isSuiteCall(node)) for (const p of optionKeys(node, new Set(["skip", "only", "todo"]))) if (p.value.type === "Literal" && p.value.value !== false) report("Run the test or delete it: a skipped, todo or focused test proves nothing.", p)
  }),
  "no-test-retries": suiteRule((node, report) => {
    if (!isSuiteCall(node)) return
    for (const p of optionKeys(node, new Set(["retry", "retries", "repeats"]))) report("Fix the flaky test or delete it: a retry hides the failure, and CI never re-runs a test.", p)
    if (/^(jest|vi)$/.test(node.callee.object?.name) && node.callee.property?.name === "retryTimes") report("Fix the flaky test or delete it: a retry hides the failure, and CI never re-runs a test.")
  }),
  "no-test-env": restricted([
    { selector: `MemberExpression:matches(${envObject})[computed=false][property.name=${testEnvName}]`, message: "Production code does not ask whether it runs under a test: inject the dependency or take a setting, and let the test pass its own." },
    { selector: `MemberExpression:matches(${envObject})[computed=true][property.value=${testEnvName}]`, message: "Production code does not ask whether it runs under a test: inject the dependency or take a setting, and let the test pass its own." },
    { selector: `VariableDeclarator:matches([init.property.name='env'], [init.name='env']) > ObjectPattern > Property[key.name=${testEnvName}]`, message: "Production code does not ask whether it runs under a test: inject the dependency or take a setting, and let the test pass its own." },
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

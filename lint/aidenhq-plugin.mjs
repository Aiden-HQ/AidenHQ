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
const envObject = "[object.property.name='env'], [object.property.value='env'], [object.name='env']"
const legacyName = "/(^|_)(legacy|compat|fallback|until)|(Legacy|Compat|Fallback|Until)/i"

const rules = {
  "no-disabled-tests": suiteRule((node, report) => {
    const name = node.callee.property?.name
    // `test.skip(condition, reason)` inside a body (Playwright) decides at run time and passes; a title, a literal or no argument disables the test.
    if (isSuiteCall(node) && /^(skip|todo|failing)$/.test(name) && (node.arguments.length === 0 || ["Literal", "TemplateLiteral"].includes(node.arguments[0].type))) report("Run the test or delete it: a skipped or todo test proves nothing.")
    if (isSuiteCall(node) && name === "only") report("Remove `only`: it hides every other test in the file.")
    if (/^(xit|xtest|xdescribe)$/.test(node.callee.name)) report("Run the test or delete it: a skipped test proves nothing.")
    if (isSuiteCall(node)) for (const p of optionKeys(node, new Set(["skip", "only", "todo"]))) if (p.value.type === "Literal" && p.value.value !== false) report("Run the test or delete it: a skipped, todo or focused test proves nothing.", p)
  }),
  "no-test-retries": suiteRule((node, report) => {
    const message = "Fix the flaky test or delete it: a retry hides the failure, and CI never re-runs a test."
    if (/^(jest|vi)$/.test(node.callee.object?.name) && node.callee.property?.name === "retryTimes") report(message)
    if (isSuiteCall(node)) for (const p of optionKeys(node, new Set(["retry", "retries", "repeats"]))) report(message, p)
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
  // The durable engine's tables and functions are its own: core reads runs through `core.engine_runs` and calls `engine/` (ADR 0025).
  "no-engine-sql": restricted([
    { selector: "Literal[value=/\\babsurd\\./]", message: "Only core/src/engine names the engine's `absurd.*` schema: read `core.engine_runs` or add a function to engine/." },
    { selector: "TemplateElement[value.raw=/\\babsurd\\./]", message: "Only core/src/engine names the engine's `absurd.*` schema: read `core.engine_runs` or add a function to engine/." },
  ]),
  // A task's open or closed status is one predicate: kinds/sql.ts `OPEN_TASK(alias)` and `CLOSED_TASK(alias)`.
  "no-task-status-sql": restricted([
    { selector: "Literal[value=/(?<![\\w])status\\s+(not\\s+)?in\\s*\\(\\s*'(open|waiting_owner|done|cancelled)'/i]", message: "Write a task's open or closed status with OPEN_TASK(alias) / CLOSED_TASK(alias) from core/src/kinds (sql.ts), not a literal `status in (...)`." },
    { selector: "TemplateElement[value.raw=/(?<![\\w])status\\s+(not\\s+)?in\\s*\\(\\s*'(open|waiting_owner|done|cancelled)'/i]", message: "Write a task's open or closed status with OPEN_TASK(alias) / CLOSED_TASK(alias) from core/src/kinds (sql.ts), not a literal `status in (...)`." },
  ]),
  // An error log's cause is the error itself: product telemetry reads its class, code and frames, which a message string drops.
  "no-error-text-in-error-log": restricted([
    { selector: "CallExpression[callee.name='log'][arguments.0.value='error'] CallExpression[callee.name='errText']", message: "Pass the error itself to log(\"error\", …) as its fields: log() prints and masks it, and telemetry reads its class and code." },
  ]),
  // Every transaction-scoped advisory lock is taken through its function in core/src/store/locks.ts, with the lock order beside it.
  "no-advisory-key-sql": restricted([
    { selector: "Literal[value=/advisory_xact_lock/i]", message: "Take an advisory lock through its function in core/src/store/locks.ts (add one there, with its place in the lock order), not an inline `pg_advisory_xact_lock` call." },
    { selector: "TemplateElement[value.raw=/advisory_xact_lock/i]", message: "Take an advisory lock through its function in core/src/store/locks.ts (add one there, with its place in the lock order), not an inline `pg_advisory_xact_lock` call." },
  ]),
  // The kernel finds a module by what it declares, never by its folder name.
  "no-module-name-lookup": restricted([
    { selector: "CallExpression[callee.object.property.name='modules'][callee.property.name=/^(get|has)$/] > Literal", message: "Find a module by what it declares (`powers:`, `provides:`, its tier), not by its name ([R:design.generic-core]): a renamed or third-party module then works too." },
    { selector: "CallExpression[callee.name='moduleSecretName'][arguments.0.type='Literal']", message: "Find a module by what it declares (`powers:`, `provides:`, its tier), not by its name ([R:design.generic-core]): a renamed or third-party module then works too." },
    { selector: "BinaryExpression[operator=/^[!=]==?$/][left.property.name='name'][left.object.property.name='module'][right.type='Literal']", message: "Find a module by what it declares (`powers:`, `provides:`, its tier), not by its name ([R:design.generic-core]): a renamed or third-party module then works too." },
  ]),
  // A spread call argument puts every element on the stack: a few hundred thousand rows throw RangeError.
  "no-spread-args": restricted([
    { selector: "CallExpression[callee.property.name='push'] > SpreadElement[argument.type!='ArrayExpression']", message: "Spreading a list into push() overflows the stack on a large list: loop with `for (const x of list) out.push(x)`, or build the array with concat/flatMap." },
    { selector: "CallExpression[callee.property.name='push'] > SpreadElement > ArrayExpression > SpreadElement", message: "Spreading a list into push() overflows the stack on a large list: loop with `for (const x of list) out.push(x)`, or build the array with concat/flatMap." },
    { selector: "CallExpression[callee.object.name='Math'][callee.property.name='max'] > SpreadElement:not([argument.type='ArrayExpression'])", message: "Spreading a list into Math.max overflows the stack on a large list: use `list.reduce((m, x) => Math.max(m, x), -Infinity)`." },
    { selector: "CallExpression[callee.object.name='Math'][callee.property.name='min'] > SpreadElement:not([argument.type='ArrayExpression'])", message: "Spreading a list into Math.min overflows the stack on a large list: use `list.reduce((m, x) => Math.min(m, x), Infinity)`." },
    { selector: "CallExpression[callee.object.name='Math'][callee.property.name=/^(max|min)$/] > SpreadElement > ArrayExpression > SpreadElement", message: "Spreading a list into Math.max/min overflows the stack on a large list: reduce it instead of spreading." },
  ]),
  // A deadline on a promise is proc's `within`: one timer, cleared when the promise settles and never holding the process open.
  "no-race-timeout": restricted([
    "CallExpression[callee.object.name='Promise'][callee.property.name='race'] CallExpression[callee.name=/^(setTimeout|sleep)$/]",
    "CallExpression[callee.object.name='Promise'][callee.property.name='race'] CallExpression[callee.object.name='Bun'][callee.property.name='sleep']",
  ].map((selector) => ({ selector, message: "Bound the promise with `within(p, ms, onLate)` from core/src/proc instead of racing it against a timer." }))),
  // A swallowed failure needs its reason on record: `// ignore: <why>` on the catch or the line above it (or inside an empty block).
  "no-silent-catch": {
    meta: { type: "problem", schema: [] },
    create: (context) => {
      const message = "Say why this failure is expected with a `// ignore: <why>` comment on or just above it, or handle the error."
      const marked = (from, to) => context.sourceCode.getAllComments().some((c) => /^\s*ignore:\s*\S/.test(c.value) && c.loc.start.line >= from - 1 && c.loc.start.line <= to)
      const noop = (fn) => (fn?.type === "ArrowFunctionExpression" || fn?.type === "FunctionExpression") && fn.params.every((p) => p.type === "Identifier") && (fn.body.type === "BlockStatement"
        ? fn.body.body.every((st) => st.type === "ReturnStatement" && !st.argument)
        : (fn.body.type === "Identifier" && fn.body.name === "undefined") || (fn.body.type === "Literal" && fn.body.value === null && fn.body.raw === "null"))
      return {
        CatchClause(node) {
          if (node.body.body.length === 0 && !marked(node.loc.start.line, node.loc.end.line)) context.report({ node, message })
        },
        CallExpression(node) {
          const callee = node.callee
          if (callee.type !== "MemberExpression" || callee.computed || callee.property.name !== "catch" || !noop(node.arguments[0])) return
          if (!marked(callee.property.loc.start.line, node.loc.end.line)) context.report({ node, message })
        },
      }
    },
  },
  // Server code keeps times as UTC instants and never reads the host's timezone ([R:safety.utc-times]).
  "no-host-date-parts": restricted([
    { selector: "CallExpression[callee.property.name=/^(getHours|setHours|getMinutes|setMinutes|getDate|setDate|getDay|getMonth|setMonth|getFullYear|setFullYear|getTimezoneOffset)$/]", message: "Use the getUTC*/setUTC* methods, or Intl.DateTimeFormat with the owner's timeZone ([R:safety.utc-times])." },
  ]),
  "no-zoneless-date-format": {
    meta: { type: "problem", schema: [] },
    create: (context) => {
      const message = "Pass timeZone (the owner's `timezone` setting), or keep the ISO instant ([R:safety.utc-times])."
      const text = (n) => context.sourceCode.getText(n)
      const check = (node) => {
        const args = node.arguments.map(text).join(",")
        if (/\btimeZone\b/.test(args)) return
        if (node.callee.property?.name === "toLocaleString" && !/\b(hour|minute|weekday|month|day|year|dateStyle|timeStyle)\b/.test(args)) {
          // No date options: a Date (formatted in the host's zone) unless the receiver is a number.
          if (!/(\bDate\b[^;]*|\w*(date|time|stamp|At|when)\w*\)?)$/i.test(text(node.callee.object))) return
        }
        context.report({ node, message })
      }
      return {
        "CallExpression[callee.property.name=/^(toLocaleDateString|toLocaleTimeString|toLocaleString)$/]": check,
        ":matches(CallExpression, NewExpression)[callee.object.name='Intl'][callee.property.name='DateTimeFormat']": check,
      }
    },
  },
  "no-zoneless-wall-clock": {
    meta: { type: "problem", schema: [] },
    create: (context) => ({
      "CallExpression[callee.property.name='replace']"(node) {
        const [from, to] = node.arguments
        const isT = from?.type === "Literal" && (from.value === "T" || String(from.regex?.pattern) === "T")
        if (!isT || to?.type !== "Literal" || to.value !== " ") return
        if (!/UTC/.test(context.sourceCode.lines[node.loc.start.line - 1])) context.report({ node, message: "Keep the ISO instant with its Z, or say UTC on the same line ([R:safety.utc-times])." })
      },
    }),
  },
  // SQLite's `datetime('now')` is zone-less; Postgres timestamptz (CURRENT_TIMESTAMP, now()) is an instant.
  "no-sqlite-now": restricted([
    { selector: "Literal[value=/datetime\\(\\s*'now'/i]", message: "Store epoch ms or strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ([R:safety.utc-times])." },
    { selector: "TemplateElement[value.raw=/datetime\\(\\s*'now'/i]", message: "Store epoch ms or strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ([R:safety.utc-times])." },
  ]),
  // `as` is a claim the compiler cannot check; at a parsed boundary say so with `// as: <why>` on the line or the line above.
  "no-as-assertion": {
    meta: { type: "problem", schema: [] },
    create: (context) => {
      const message = "Parse the value at the boundary and derive the type from the schema, or mark a parsed boundary with `// as: <why>`. [R:code.as-at-boundaries]"
      const marked = (from, to) => context.sourceCode.getAllComments().some((c) => /^\s*as:\s*\S/.test(c.value) && c.loc.start.line >= from - 1 && c.loc.start.line <= to)
      return {
        TSAsExpression(node) {
          const t = node.typeAnnotation
          if (t.type === "TSUnknownKeyword" || (t.type === "TSTypeReference" && t.typeName?.name === "const")) return
          // Reported from where the value ends: the line a diff adds when the assertion is new.
          if (!marked(node.loc.start.line, node.loc.end.line)) context.report({ loc: { start: node.expression.loc.end, end: t.loc.end }, message })
        },
      }
    },
  },
  "no-lint-suppress": {
    meta: { type: "problem", schema: [] },
    create: (context) => ({
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (/^\s*(oxlint|eslint)-(disable|enable)/.test(comment.value)) context.report({ loc: comment.loc, message: "Fix the code the rule flags instead of switching the rule off: the message names the fix. [R:code.no-suppressions]" })
        }
      },
    }),
  },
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
  // History (which issue or PR changed this) belongs in the decision logs and git; a comment keeps only the why. Tests may name
  // fixture tasks and PRs but not a real issue or spec section.
  "no-ticket-refs": {
    meta: { type: "problem", schema: [] },
    create: (context) => {
      const isTest = /(\.test\.[a-z]+|\/test\/|\/fixtures\/)/.test(context.filename);
      // A test names fixture tasks and PRs (a short task id, a PR number after "PR"), so there only a real-looking reference counts: a long task number, an
      // issue or bug number, a bare hash number, or a spec section.
      const real = isTest ? /\b(?:issue|bug|fix(?:es)?) #\d+|\bWOR-\d{4,}|(?<!PR )(?<![\w/])#\d{3,}|§\s?\d|\w[\w.-]*#\d{2,}/i : /(^|[^\w/])#\d{2,}|§\s?\d|\w[\w.-]*#\d{2,}|\bWOR-\d+|\bPRs? \d+|\b(?:issue|bug) #\d/i;
      return {
        Program() {
          for (const comment of context.sourceCode.getAllComments()) {
            // Syntax examples, not references: placeholder owner/repo#n, an HTML entity, an RFC section.
            const text = comment.value.replace(/\b(?:owner|acme|o)\/[\w.-]+#\d+|&(?:amp;)?#\d+;?|RFC \d+ §[\d.]+/g, "");
            if (real.test(text)) context.report({ loc: comment.loc, message: "Drop the issue, PR or section number and keep the non-obvious why: history belongs in git and the decision logs." });
          }
        },
      };
    },
  },
}

export default { meta: { name: "aidenhq" }, rules }

// The instance repo files an apply may land and a settings write may touch: instance.yaml, apps.yaml, the owner's profile,
// a module agent's added rules (agents/<key>.md) and handbook fork (agents/<key>/AGENTS.md), and a local module's
// module.yaml, agents' handbooks and skills (a skill's SKILL.md and the references/<name>.md files it splits detail into).
// Pure: the kernel's apply and both code hosts (codehost-local imports it, codehost-github holds a copy,
// scripts/sync-shared.ts) read this one list.
// A reference file is one .md, one folder deep; the apply's DIFF_MAX (apply-tier.ts) already bounds what one can bring.
export const APPLY_PATHS = /^(instance\.yaml|apps\.yaml|owner\/profile\.md|agents\/[\w.-]+\.md|agents\/[a-z0-9][a-z0-9-]*\/AGENTS\.md|modules\/[a-z0-9][a-z0-9-]*\/(module\.yaml|agents\/[a-z0-9][a-z0-9-]*\/AGENTS\.md|skills\/[a-z0-9][a-z0-9-]*\/(SKILL\.md|references\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md)))$/;

/** Files a change touches outside what apply may land. */
export const strayFiles = (files: string[]) => files.filter((f) => !APPLY_PATHS.test(f));

// The instance repo files a settings write may touch (SETTINGS_PATHS: instance.yaml, apps.yaml, the owner's profile, a module
// agent's added rules agents/<key>.md and handbook fork agents/<key>/AGENTS.md, and a local module's module.yaml, agents'
// handbooks and skills) and the files an apply may land (APPLY_PATHS: those, and every file of a local module under the file
// policy MODULE_FILE). Pure: the kernel's apply and both code hosts (codehost-local imports it, codehost-github holds a copy,
// scripts/sync-shared.ts) read these lists. A file's mode, size and text are the code hosts' to check (fileAt: 100644, text, 1 MB).
export const SETTINGS_PATHS = /^(instance\.yaml|apps\.yaml|owner\/profile\.md|agents\/[\w.-]+\.md|agents\/[a-z0-9][a-z0-9-]*\/AGENTS\.md|modules\/[a-z0-9][a-z0-9-]*\/(module\.yaml|agents\/[a-z0-9][a-z0-9-]*\/AGENTS\.md|skills\/[a-z0-9][a-z0-9-]*\/SKILL\.md))$/;

/**
 * A local module's own file, `modules/<name>/<path>`: each segment starts with a letter, digit or _ (no hidden files but a
 * last `.dockerignore`), and none is `node_modules` or `dist` (installed and built output is never landed).
 */
export const MODULE_FILE = /^modules\/[a-z0-9][a-z0-9-]{0,62}\/(?:(?!(?:node_modules|dist)\/)[A-Za-z0-9_][A-Za-z0-9._@+-]*\/)*(?:(?!(?:node_modules|dist)$)[A-Za-z0-9_][A-Za-z0-9._@+-]*|\.dockerignore)$/;

/** What an apply may land: the settings paths, and a local module's files. */
export const APPLY_PATHS = new RegExp(`${SETTINGS_PATHS.source}|${MODULE_FILE.source}`);

/** Files a change touches outside what apply may land. */
export const strayFiles = (files: string[]) => files.filter((f) => !APPLY_PATHS.test(f));

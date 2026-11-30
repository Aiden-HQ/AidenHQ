// The instance repo files a settings write may touch (SETTINGS_PATHS) and the files an apply may land (APPLY_PATHS: those plus every file of a local module under MODULE_FILE). Pure: the kernel's apply and both code hosts read these lists (codehost-local imports it, codehost-github holds a copy via scripts/sync-shared.ts). Mode, size and text checks are the code hosts' (fileAt: 100644, text, 1 MB).
export const SETTINGS_PATHS = /^(instance\.yaml|apps\.yaml|owner\/profile\.md|agents\/[\w.-]+\.md|agents\/[a-z0-9][a-z0-9-]*\/AGENTS\.md|modules\/[a-z0-9][a-z0-9-]*\/(module\.yaml|agents\/[a-z0-9][a-z0-9-]*\/AGENTS\.md|skills\/[a-z0-9][a-z0-9-]*\/SKILL\.md))$/;

/** A local module's file `modules/<name>/<path>`: segments start with a letter, digit or _ (no hidden files but a last `.dockerignore`), none is `node_modules` or `dist` (built output never lands). */
export const MODULE_FILE = /^modules\/[a-z0-9][a-z0-9-]{0,62}\/(?:(?!(?:node_modules|dist)\/)[A-Za-z0-9_][A-Za-z0-9._@+-]*\/)*(?:(?!(?:node_modules|dist)$)[A-Za-z0-9_][A-Za-z0-9._@+-]*|\.dockerignore)$/;

export const APPLY_PATHS = new RegExp(`${SETTINGS_PATHS.source}|${MODULE_FILE.source}`);

export const strayFiles = (files: string[]) => files.filter((f) => !APPLY_PATHS.test(f));

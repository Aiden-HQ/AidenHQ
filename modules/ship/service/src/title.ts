// The `policy` job's Conventional Commit title rule (ci.yml), the same pattern github's retitle.json and pr.json enforce: tells a title the check rejects from a title step that failed otherwise; only the first is cleared by a title edit.
const CONVENTIONAL = /^(feat|fix|docs|chore|test|refactor|perf|ci|build|style|revert)(\([a-z0-9][a-z0-9._/-]*\))?!?: \S/;

export const conventional = (title: string | undefined) => title !== undefined && CONVENTIONAL.test(title);

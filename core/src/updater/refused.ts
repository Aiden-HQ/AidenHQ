// A failed release check: never installed, told once (manifest.ts re-exports it). Its own file so signed.ts and manifest.ts need not import each other.
export class Refused extends Error {}

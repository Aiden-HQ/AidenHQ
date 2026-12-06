// The SBOM batch the inventory step writes: `targets.tsv` (target, file, error, commit, out-of-scope reason), one syft
// JSON per target, and `images.complete` when every configured image was listed. One generation is read through one handle:
// the writer swaps `current/` between passes, so re-opening per file could pair one generation's index with another's SBOMs.
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type BatchTarget = { target: string; file?: string; error?: string; commit?: string; outOfScope?: string };
export type Batch = { finishedAt: Date | null; targets: BatchTarget[]; imagesComplete: boolean; close?: () => void };

export function parseTargets(text: string, dir: string, path = (f: string): string => join(dir, f)): BatchTarget[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [target = "", f = "", error = "", commit = "", outOfScope = ""] = line.split("\t");
      return { target, ...(f && f !== "-" ? { file: path(f) } : {}), ...(error ? { error } : {}), ...(commit ? { commit } : {}), ...(outOfScope ? { outOfScope } : {}) };
    })
    .filter((t) => t.target);
}

const viaDir = (fd: number, name: string): string => `/proc/${process.pid}/fd/${fd}/${name}`;
const attempt = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};

export function readSbomBatch(dir: string): Batch {
  const fd = attempt(() => openSync(dir, "r"));
  if (fd === null) return { finishedAt: null, targets: [], imagesComplete: false };
  const index = attempt(() => readFileSync(viaDir(fd, "targets.tsv"), "utf8"));
  if (index === null) {
    closeSync(fd);
    return { finishedAt: null, targets: [], imagesComplete: false };
  }
  const mtime = attempt(() => {
    const f = openSync(viaDir(fd, "targets.tsv"), "r");
    try {
      return fstatSync(f).mtime;
    } finally {
      closeSync(f);
    }
  });
  const complete = attempt(() => closeSync(openSync(viaDir(fd, "images.complete"), "r"))) !== null;
  return { finishedAt: mtime, targets: parseTargets(index, dir, (f) => viaDir(fd, f)), imagesComplete: complete, close: () => attempt(() => closeSync(fd)) ?? undefined };
}

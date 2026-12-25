import { createHash } from "node:crypto";
import { isMap, REVIEW_PART_MAX, REVIEW_PARTS_MAX, REVIEW_WRITE_MAX } from "../kinds/index.ts";

const isStringMap = (v: unknown): v is Record<string, string> => isMap(v) && Object.values(v).every((x) => typeof x === "string");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

type ReviewPart = { payload: string; index: number; count: number };
export const reviewPayload = (args: unknown, rendered: unknown | undefined) => JSON.stringify({ args, ...(rendered === undefined ? {} : { rendered }) }, null, 1);

// A pin write binds its whole change (`change`) and, for apply and library_change, the module's files (`files`): a module whose
// running pin is gone is reviewed whole from the empty tree, and the agent cannot split that change into smaller writes. Such a
// write is read in bounded parts instead, each part a valid payload carrying slices of the change and files beside the write's
// other arguments, so every character is reviewed and no part is skipped. `change_digest` (set by the kernel's prepare and
// bound in the write's digest) opts a write in; a write that does not carry it still goes back to the agent.
function pinParts(write: { args: unknown; rendered?: unknown }): ReviewPart[] | undefined {
  const args = write.args;
  if (!isMap(args) || typeof args.change !== "string" || args.change.length === 0) return undefined;
  if (typeof args.change_digest !== "string" || args.change_digest !== sha256(args.change)) return undefined;
  const files = args.files === undefined ? {} : isStringMap(args.files) ? args.files : undefined;
  if (files === undefined) return undefined;
  const meta: Record<string, unknown> = { ...args };
  delete meta.change;
  delete meta.files;
  type Piece = { kind: "change" } | { kind: "file"; path: string };
  type Slice = { piece: Piece; text: string };
  const units: { piece: Piece; text: string }[] = [
    { piece: { kind: "change" }, text: args.change },
    ...Object.keys(files).sort().map((path) => ({ piece: { kind: "file" as const, path }, text: files[path] ?? "" })),
  ];
  const partPayload = (slices: Slice[]): string => {
    const part: Record<string, unknown> = { ...meta };
    const change = slices.filter((s) => s.piece.kind === "change").map((s) => s.text).join("");
    if (change) part.change = change;
    const partFiles: Record<string, string> = {};
    for (const s of slices) if (s.piece.kind === "file") partFiles[s.piece.path] = (partFiles[s.piece.path] ?? "") + s.text;
    if (Object.keys(partFiles).length) part.files = partFiles;
    return reviewPayload(part, write.rendered);
  };
  // `REVIEW_PART_MAX` counts the serialized payload, the same units `changeRefusal` bounds a pin's change in.
  if (partPayload([]).length >= REVIEW_PART_MAX) return undefined;
  const parts: Slice[][] = [[]];
  for (const unit of units) {
    let rest = unit.text;
    if (rest.length === 0) {
      parts[parts.length - 1]?.push({ piece: unit.piece, text: "" });
      continue;
    }
    while (rest.length > 0) {
      let slices = parts[parts.length - 1]!;
      if (REVIEW_PART_MAX - partPayload(slices).length < 64) {
        if (parts.length >= REVIEW_PARTS_MAX) return undefined;
        parts.push([]);
        slices = parts[parts.length - 1]!;
      }
      let lo = 1;
      let hi = Math.min(rest.length, REVIEW_PART_MAX);
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (partPayload([...slices, { piece: unit.piece, text: rest.slice(0, mid) }]).length <= REVIEW_PART_MAX) {
          best = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      if (best === 0) return undefined;
      let take = best;
      if (take < rest.length) {
        // Never cut a surrogate pair in half; the reviewer would see a lone surrogate at the part's edge.
        const last = rest.charCodeAt(take - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
          if (take === 1) return undefined;
          take -= 1;
        }
        const nl = rest.lastIndexOf("\n", take - 1);
        if (nl >= 0 && nl + 1 > take / 2) take = nl + 1;
      }
      slices.push({ piece: unit.piece, text: rest.slice(0, take) });
      rest = rest.slice(take);
      if (rest.length > 0) {
        if (parts.length >= REVIEW_PARTS_MAX) return undefined;
        parts.push([]);
      }
    }
  }
  const payloads = parts.map((slices) => partPayload(slices));
  if (payloads.some((p) => p.length > REVIEW_PART_MAX)) return undefined;
  return payloads.map((payload, i) => ({ payload, index: i + 1, count: payloads.length }));
}

/** The reviewer's whole-payload shortcut and bounded-part split for one write. */
export function reviewParts(write: { args: unknown; rendered?: unknown }): ReviewPart[] | undefined {
  const payload = reviewPayload(write.args, write.rendered);
  return payload.length <= REVIEW_WRITE_MAX ? [{ payload, index: 1, count: 1 }] : pinParts(write);
}

// What design_evidence_put takes: the store checks a call against it and the box's `ui-review put` sizes its batches by it
// (scripts/sync-shared.ts copies this file into core/image/ui-review, its own build context).
/** The most file bytes one call stores. */
export const PUT_MAX = 8 * 1024 * 1024;
/** The most files one call takes. */
export const PUT_FILES = 50;
/** A stored file's name: letters, digits, . _ -, one of these endings. */
export const NAME = /^[\w-][\w.-]{0,119}\.(png|jpg|webp|json|md|diff|webm)$/;

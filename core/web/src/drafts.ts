// Unsent composer drafts, per draft key: the words in localStorage and attached files in memory (a File can't be kept in
// localStorage). A composer unmounts when its panel closes or its chat switches, so both outlive the component; signing
// out or another account drops both (cache.ts).
const filesByDraft = new Map<string, File[]>();

/** What a draft key holds, or nothing where there is no storage. */
export function savedDraft(key: string | undefined): string {
  if (!key) return "";
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** The files attached to a draft key, for a composer mounting again. */
export function savedDraftFiles(key: string): File[] {
  return key ? [...(filesByDraft.get(key) ?? [])] : [];
}

/** Keep a draft key's unsent files, or forget them once the last one is removed or sent. */
export function saveDraftFiles(key: string, files: File[]): void {
  if (!key) return;
  if (files.length) filesByDraft.set(key, files);
  else filesByDraft.delete(key);
}

/** Move a draft key's unsent files into the draft its words are carried to, where the new chat's composer reads them. */
export function carryDraftFiles(from: string, to: string): void {
  if (!from || !to) return;
  const files = savedDraftFiles(from);
  if (!files.length) return;
  saveDraftFiles(to, [...savedDraftFiles(to), ...files]);
}

/** Forget a draft key's unsent files when its draft is explicitly discarded. */
export function dropDraftFile(key: string): void {
  filesByDraft.delete(key);
}

/** Forget every unsent attachment (sign-out or another account). */
export function dropDraftFiles(): void {
  filesByDraft.clear();
}

/** Remove `key`'s draft while it still holds the words just sent (a composer mounted since may have saved newer ones). */
export function dropDraft(key: string, text: string) {
  try {
    if (localStorage.getItem(key) === text) localStorage.removeItem(key);
  } catch {
    /* ignore: no storage: there is no draft to drop */
  }
}

/** Move words typed while a failed send was retried into the chat that send opened, where its composer reads them. */
export function carryDraft(from: string, to: string, sent: string) {
  const newer = savedDraft(from);
  if (!newer || newer === sent) return;
  try {
    localStorage.setItem(to, newer);
    localStorage.removeItem(from);
  } catch {
    /* ignore: no storage: there is no draft to carry */
  }
}

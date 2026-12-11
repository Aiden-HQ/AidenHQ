// The stored forms older releases wrote: a mail listing cursor `<n>|<token>`, a bare Drive page token, and the `seeded` flag a
// scope carried after the old seed pass. A source that stays dormant for months meets one on its next read, so the converter
// stays: each form is read as today's on its first read and rewritten by that read's own answer, and no other code reads one.

/** A mail listing cursor in today's form (`m|<Gmail page token>`). */
export const mailPage = (page: string | undefined) => page?.replace(/^\d+\|/, "m|");

/** A Drive listing cursor in today's form (`<corpus>|<token>`); a bare token starts the listing over (a re-read of rows is harmless). */
export const drivePage = (page: string | undefined) => (page?.includes("|") ? page : undefined);

/** A scope the old seed pass covered: it announced the threads its labels hold, so its first label walk only fills the sets. */
export const wasSeeded = (state: Record<string, unknown>) => state.seeded === true;

type Moves = { message: { threadId: string; labelIds?: string[] | undefined }; labelIds?: string[] | undefined }[] | undefined;
export type HistoryPage = {
  history?: { labelsAdded?: Moves; labelsRemoved?: Moves; messagesAdded?: { message: { threadId: string; labelIds?: string[] | undefined } }[] | undefined }[] | undefined;
  nextPageToken?: string | undefined;
};

/** Every thread a History record has moved into or out of `label` since the checkpoint `read` starts from. */
export async function touchedSince(read: (page: string | undefined) => Promise<HistoryPage>, label: string): Promise<Set<string>> {
  const out = new Set<string>();
  let page: string | undefined;
  do {
    const r = await read(page);
    // Only a record that moved this label (or brought mail carrying it) is left to the history read.
    for (const rec of r.history ?? []) {
      for (const x of [...(rec.labelsAdded ?? []), ...(rec.labelsRemoved ?? [])]) if ((x.labelIds ?? []).includes(label)) out.add(x.message.threadId);
      for (const x of rec.messagesAdded ?? []) if ((x.message.labelIds ?? []).includes(label)) out.add(x.message.threadId);
    }
    page = r.nextPageToken;
  } while (page);
  return out;
}

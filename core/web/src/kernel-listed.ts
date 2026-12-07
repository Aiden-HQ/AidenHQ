// The organisation choice and a sign-in's access options have no Board API route wired in the web yet. Their screens stay in
// place behind these seams; each action shows "Coming with the next update" until its route lands.
// TODO(board-api F): replace each seam with a route in kernel-connections.ts (organisation apply; the scopes a connect asks
// for) and set LISTED_READY to true.
export const LISTED_READY = false;
export const COMING = "Coming with the next update";

const later = <T>(): Promise<T> => Promise.reject(new Error(COMING));

export const listedApi = {
  organisationApply: (_id: string, _module?: string, _explicit?: boolean) => later<{ ok: boolean; results: { module: string; secret: string; ok: boolean; error?: string }[] }>(),
};

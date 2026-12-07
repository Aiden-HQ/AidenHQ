// Owner-added connections, the organisation choice and a sign-in's access options have no Board API route yet. Their screens
// stay in place behind these seams; each action shows "Coming with the next update" until Board API PR F lands the route.
// TODO(board-api F): replace each seam with a route in kernel-connections.ts (create, test, refresh, remove, tools, grants,
// review every call; organisation apply; the scopes a connect asks for) and set LISTED_READY to true.
import type { ListedData, RefreshResult, SaveBody, TestBody, TestResult } from "./legacy/listed-connections";

export const LISTED_READY = false;
export const COMING = "Coming with the next update";

const later = <T>(): Promise<T> => Promise.reject(new Error(COMING));

export const listedApi = {
  /** What an Add connection form needs to start: no agents or taken names are known yet. */
  list: (): Promise<ListedData> => Promise.resolve({ ready: false, agents: [], connections: [] }),
  test: (_b: TestBody) => later<TestResult>(),
  save: (_b: SaveBody) => later<{ identifier: string; revision: number }>(),
  refresh: (_name: string) => later<RefreshResult>(),
  remove: (_b: { name: string; revision: number }) => later<{ identifier: string }>(),
  organisationApply: (_id: string, _module?: string, _explicit?: boolean) => later<{ ok: boolean; results: { module: string; secret: string; ok: boolean; error?: string }[] }>(),
};

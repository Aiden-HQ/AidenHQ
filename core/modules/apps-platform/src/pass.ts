import { passRoom, type HostApi } from "@aidenhq/core-sdk";

export type Query = HostApi["db"]["query"];

/** The room a commit of work already done keeps for its own statement and the pass's answer. */
export const WRITE_RESERVE_MS = 1_000;

/** Whether a work pass still has room for another read or unit before its own writes and answer. */
export const inPass = (ctx: Pick<HostApi, "call">, by?: number): boolean => passRoom(ctx) && (by === undefined || Date.now() < by);

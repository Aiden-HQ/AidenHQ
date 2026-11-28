// The VAPID key pair (P-256): made on first start and kept in the data dir, so every phone's subscription stays valid across restarts.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import webpush from "web-push";
import type { Vapid } from "./send.js";

type Keys = Pick<Vapid, "publicKey" | "privateKey">;

export function loadVapid(path: string, subject: string): Vapid {
  if (existsSync(path)) return { ...(JSON.parse(readFileSync(path, "utf8")) as Keys), subject };
  const keys = webpush.generateVAPIDKeys();
  writeFileSync(path, JSON.stringify(keys), { mode: 0o600 });
  return { ...keys, subject };
}

/** `mailto:` the owner's email, else the board's address (both are what push services accept to reach the sender). */
export function vapidSubject(ownerEmail: string, boardUrl: string): string {
  if (ownerEmail) return `mailto:${ownerEmail}`;
  if (/^https:\/\//.test(boardUrl)) return boardUrl;
  throw new Error("OWNER_EMAIL or BOARD_LAN_URL (https) is needed for the VAPID subject");
}

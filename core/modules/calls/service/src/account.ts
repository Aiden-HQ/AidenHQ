// Aiden's Google sign-in, as the kept profile shows it: read from Chromium's own cookie file, never through the browser.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PROFILE } from "../../../browser/service/src/browser.ts";
import { Account } from "./meet/tab.ts";

const COPY = "/tmp/cookies";
const ACCOUNT = "/data/account.json";
/** Chromium counts microseconds from 1601. */
const chromiumTime = (ms: number) => (ms + 11_644_473_600_000) * 1_000;

/** Whether a Google session is kept, or null when that cannot be read. `since`: only one Google gave after that moment. */
export function session(since = 0): boolean | null {
  const file = ["Default/Network/Cookies", "Default/Cookies"].map((f) => `${PROFILE}/${f}`).find((f) => existsSync(f));
  if (!file) return false;
  try {
    // A copy: the running browser keeps its own file locked. One taken in mid-write does not open, and the next look settles it.
    copyFileSync(file, COPY);
    const db = new Database(COPY);
    try {
      return db.query("select 1 from cookies where host_key = '.google.com' and name = 'SID' and expires_utc > ? and last_update_utc > ?").get(chromiumTime(Date.now()), since && chromiumTime(since)) !== null;
    } finally {
      db.close();
    }
  } catch (e) {
    console.error("the kept sign-in could not be read", e);
    return null;
  } finally {
    rmSync(COPY, { force: true });
  }
}

/** Whose sign-in it is, as Google's account page named it. */
export function savedAccount(): Account | undefined {
  try {
    return Account.parse(JSON.parse(readFileSync(ACCOUNT, "utf8")));
  } catch {
    return undefined;
  }
}
export function saveAccount(account: Account | undefined): void {
  if (account) writeFileSync(ACCOUNT, JSON.stringify(account));
  else rmSync(ACCOUNT, { force: true });
}

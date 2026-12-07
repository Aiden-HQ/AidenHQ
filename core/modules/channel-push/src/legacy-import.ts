// The phone notifications' cutover import (phase 8 Task 7): the legacy push.sqlite holds the devices that had enrolled. The new
// module keeps no table of its own: a device's subscription belongs to the core (`core.push_subscriptions`), bound to the
// VAPID key it enrolled under, so nothing is carried here.
import { legacyImport } from "@aidenhq/core-sdk";

export const PUSH_DB = "data/modules/channel-push/push/push.sqlite";

const DROPPED = [{ table: "device", why: "a device's subscription is tied to the VAPID key it enrolled under and this core signs with its own: open the Board on each phone to enroll it again" }];

export default legacyImport("channel-push", async (run) => {
  const store = run.store(PUSH_DB);
  if (!store?.has("device")) return { counts: {} };
  const n = Number(store.rows("select count(*) as n from device")[0]?.n ?? 0);
  return { counts: {}, ...(n > 0 ? { dropped: DROPPED } : {}) };
});

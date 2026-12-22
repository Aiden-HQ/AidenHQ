// The phone's install prompt: shown once on Home after setup, in a browser tab on a phone. Settings' Phone app card keeps
// the instructions. Android offers the browser's own install; an iPhone only installs from Safari's Share menu.
import { useState, useSyncExternalStore } from "react";
import { useQuery } from "./cache";
import { isSignedOut } from "./kernel";
import { INSTALL } from "./PhoneApp";
import { platformOf, standalone } from "./phone";
import { QUERIES } from "./queries";
import { useHash } from "./route";
import { Button, Dialog } from "./ui";

const KEY = "aidenhq.install-sheet";
const seen = () => {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    // No storage: asking on every visit would nag, so it is not asked at all.
    return true;
  }
};
const remember = () => {
  try {
    localStorage.setItem(KEY, "1");
  // ignore: no storage: the sheet is not shown at all there
  } catch {}
};

type InstallPrompt = Event & { prompt: () => Promise<unknown> };
// The browser offers its install once, whenever it chooses: kept until the sheet's button uses it, and the sheet redraws
// when it arrives. Where the sheet will never be shown, the browser's own banner is left alone.
let offered: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
window.addEventListener("beforeinstallprompt", (e) => {
  if (!("prompt" in e) || seen() || platformOf() === "desktop") return;
  e.preventDefault();
  offered = e as InstallPrompt; // as: checked for `prompt`; the DOM types don't declare this event
  for (const f of listeners) f();
});

export function InstallSheet() {
  const hash = useHash();
  const [done, setDone] = useState(seen);
  const home = hash === "" || hash === "#" || hash === "#/";
  return done || !home || platformOf() === "desktop" || standalone() ? null : <AfterSetup onDone={() => (remember(), setDone(true))} />;
}

function AfterSetup({ onDone }: { onDone: () => void }) {
  const { data } = useQuery(QUERIES.home);
  const prompt = useSyncExternalStore(subscribe, () => offered);
  const setUp = data && "getStarted" in data && data.getStarted?.phase === "done";
  if (!setUp || isSignedOut()) return null;
  const ios = platformOf() === "ios";
  const install = () => void prompt?.prompt().finally(onDone);
  return (
    <Dialog
      open
      onClose={onDone}
      title="Put AidenHQ on your home screen"
      actions={
        <>
          {prompt ? <Button variant="primary" onClick={install}>Install app</Button> : <Button variant="primary" onClick={onDone}>Got it</Button>}
          {prompt && <Button variant="quiet" onClick={onDone}>Not now</Button>}
        </>
      }
    >
      <div className="install-sheet">
        <img src="/icon-192.png" alt="" width={56} height={56} />
        <p>Get a notification when something needs you. Tap it to open the decision.</p>
      </div>
      {!prompt && <p className="install-how">{ios ? "On iPhone: tap Share, then Add to Home Screen." : INSTALL.android}</p>}
    </Dialog>
  );
}

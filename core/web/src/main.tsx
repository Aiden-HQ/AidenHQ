import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { InstallSheet } from "./InstallSheet";
import { FirstRun } from "./FirstRun";
import { ErrorBoundary } from "./ErrorBoundary";
import { watchErrors } from "./error-report";
import { watchBoardHealth } from "./board-health";
import { live } from "./events";
import { preloadBoot } from "./queries";
import { warmPages } from "./pages";
import { useHash } from "./route";
// Tokens, then the components, then the older page styles (which may refine a component in place).
import "./ui/tokens.css";
import "./ui/ui.css";
import "./styles.css";

watchErrors();

// The tab a chat's Connect card opened for a sign-in is back from the vendor: the chat that asked is still open in the other tab
// and carries on by itself, so this one closes (where the browser won't, it shows that chat).
if (/[?&]signin=back\b/.test(location.hash)) window.close();

// A tab still running the build from before a deploy can't load that build's page chunks any more: reload into the new one
// (once a minute at most, so a genuinely missing chunk can't loop).
window.addEventListener("vite:preloadError", (e) => {
  try {
    const last = Number(sessionStorage.getItem("chunk-reload") ?? 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem("chunk-reload", String(Date.now()));
  // ignore: no storage: the reload goes on without the guard
  } catch {}
  e.preventDefault();
  location.reload();
});

/**
 * The last resort around the app. It reads the route itself: when App throws, it unmounts with App's own hashchange
 * listener, so the reset key has to come from outside it, or a caught error would stay until a reload.
 */
function Root() {
  const route = useHash();
  return (
    <ErrorBoundary resetKey={route}>
      <App />
      <InstallSheet />
    </ErrorBoundary>
  );
}

// First run opens at /setup?token=: it needs no session, so it renders before the app and its boot queries.
const setup = location.pathname === "/setup" ? new URLSearchParams(location.search).get("token") : null;
if (!setup) (preloadBoot(), warmPages());
// Product telemetry's Board health: catalogued actions' timings and the live stream's fallback time (kept only while telemetry is on).
watchBoardHealth(live);

createRoot(document.getElementById("root")!).render(
  <StrictMode>{setup ? <FirstRun token={setup} /> : <Root />}</StrictMode>,
);

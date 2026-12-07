import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { FirstRun } from "./FirstRun";
import { ErrorBoundary } from "./ErrorBoundary";
import { preloadBoot } from "./queries";
import { bootedBuild, watchBuild } from "./build-check";
// Tokens, then the components, then the older page styles (which may refine a component in place).
import "./ui/tokens.css";
import "./ui/ui.css";
import "./styles.css";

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

// A tab that came back after a deploy: its cached chunks never 404, so the handler above can't see the new build. Compare
// the server's build id with the one this page booted with, and offer the reload once when it changed (build-check.ts). The
// page reloads only when the owner asks: an unsaved settings edit lives in React state and a reload would drop it.
const updates = { offer: null as ((build: string) => void) | null };
watchBuild(bootedBuild(), (build) => updates.offer?.(build));

/**
 * The last resort around the app. It reads the route itself: when App throws, it unmounts with App's own hashchange
 * listener, so the reset key has to come from outside it, or a caught error would stay until a reload.
 */
function Root() {
  const [route, setRoute] = useState(location.hash);
  // The build a deploy replaced this one with, once a check found one: the app says so above the page.
  const [update, setUpdate] = useState<string | null>(null);
  useEffect(() => {
    updates.offer = setUpdate;
    return () => {
      updates.offer = null;
    };
  }, []);
  useEffect(() => {
    const changed = () => setRoute(location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  return (
    <ErrorBoundary resetKey={route}>
      <App updateIn={update} />
    </ErrorBoundary>
  );
}

// First run opens at /setup?token=: it needs no session, so it renders before the app and its boot queries.
const setup = location.pathname === "/setup" ? new URLSearchParams(location.search).get("token") : null;
if (!setup) preloadBoot();
createRoot(document.getElementById("root")!).render(
  <StrictMode>{setup ? <FirstRun token={setup} /> : <Root />}</StrictMode>,
);

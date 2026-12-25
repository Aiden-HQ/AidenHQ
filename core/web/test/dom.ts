// Preload for test/web (see the test script): registers happy-dom's window globals (document, HTMLElement, ...) before any
// test module loads, because React reads `document` once at import. Server tests run without it, on Node's own globals.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const nodeFetch = globalThis.fetch;
GlobalRegistrator.register();
globalThis.fetch = nodeFetch;

// The board is a dev build under test: the pages only a dev build has (#/design) exist.
(import.meta.env as Record<string, unknown>).DEV = true;

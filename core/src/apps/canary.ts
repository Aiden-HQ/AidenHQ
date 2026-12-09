import kit from "./canary/kit.cjs" with { type: "text" };
import discovery from "./canary/discovery.cjs" with { type: "text" };
import canary from "./canary/canary.cjs" with { type: "text" };

// app_page_canary's renderer (ported from legacy apps-mcp canary.ts and its scripts): the kernel's own program, never a
// module's, because its input carries the test user's one-time handoff code. It runs as one launcher job on the canary's own
// internal network, whose one other member is the gate's test door.

/** The renderer for `node -e`: the kit, the feedback form discovery and the run, under one `VARS` of the values only this side knows. */
export const CANARY_SCRIPT = `const VARS = ${JSON.stringify({ timeout: 20_000 })};\n${kit}${discovery}${canary}`;
/** The discovery rules alone, for the tests: the same source the renderer runs. */
export const CANARY_DISCOVERY = discovery;
/** The test door's port and host suffix (core/modules/apps-platform/gate/src/test-door.ts). */
export const TEST_DOOR_PORT = 3132;
export const canaryOrigin = (app: string) => `http://${app}.canary.localhost:${TEST_DOOR_PORT}`;
/** The browser's own limit: the script ends itself at 55 s. */
export const CANARY_TIMEOUT_MS = 60_000;
/**
 * The handoff's code and state are one-time credentials: a URL or message that quotes them is scrubbed before it leaves, and
 * so is anything shaped like a session token (the browser never reads its HttpOnly cookie, but nothing it reports may carry one).
 */
export const scrubHandoff = (s: string) => s.replace(/([?&](?:code|state)=)[^&\s"'<>]+/g, "$1***").replace(/ahqt_[A-Za-z0-9_-]{43}/g, "***");

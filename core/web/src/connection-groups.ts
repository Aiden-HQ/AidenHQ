// What the Connections door shows of a connection: the kernel decides the state (`connectionView`); this groups tiles by
// what needs the owner and words their one line.
import type { ConnectionTile } from "./kernel-connections";

const NEEDS = new Set(["needs_reconnect", "problem", "needs_setup"]);

export interface Groups {
  needs: ConnectionTile[];
  connected: ConnectionTile[];
  notConnected: ConnectionTile[];
  builtIn: ConnectionTile[];
}

/** Needs you first, then what works, then what was never connected; services and built-in connections sit in a fold. */
export function groupTiles(tiles: ConnectionTile[]): Groups {
  const g: Groups = { needs: [], connected: [], notConnected: [], builtIn: [] };
  for (const t of tiles) {
    const s = t.view.state;
    if (t.kind === "service" || (s === "connected" && t.view.label === "Built in")) g.builtIn.push(t);
    else if (NEEDS.has(s)) g.needs.push(t);
    else if (s === "connected") g.connected.push(t);
    else g.notConnected.push(t);
  }
  return g;
}

/** The tile's one line: what is wrong, or which account it is signed in as. A problem's `why` is the kernel's own text
 * (it can name a module or a tool), so the tile says it plainly and the dialog keeps the detail. */
export const tileLine = (t: ConnectionTile) => t.view.state === "problem" ? "Not working right now" : t.view.why ?? (t.view.state === "connected" ? (t.account ?? "") : "");

/** Whether this connection has a sign-in the owner can start. */
export const canSignIn = (t: Pick<ConnectionTile, "signin">) => !!t.signin && t.signin.mode !== "none";

/** "Reconnect", "Change access" or "Connect": the kernel's own action label. */
export const connectWord = (t: Pick<ConnectionTile, "view">) => (t.view.action?.kind === "setup" ? "Connect" : (t.view.action?.label ?? "Connect"));

/** A connection or module name as words ("channel-push" becomes "Channel push"). */
export const displayName = (name: string) => name.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** The tiles with something the owner can do now (a banner lists the ones that worked and stopped). */
export const tonesFor = (s: ConnectionTile["view"]["state"]) => (s === "connected" ? "ok" : s === "problem" ? "failed" : s === "needs_reconnect" || s === "needs_setup" ? "needs" : "idle") as "ok" | "failed" | "needs" | "idle";

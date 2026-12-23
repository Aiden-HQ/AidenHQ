// The one button for a stopped run's cause, on a chat and on Home. "Try again" is its own button.
import type { RunFailure } from "../../src/board/contract.ts";

const FIX: Record<Exclude<RunFailure["fix"], "retry">, { label: string; href: (f: Pick<RunFailure, "connection">) => string }> = {
  signin: { label: "Sign in again", href: () => "#/settings/model" },
  credit: { label: "Add credit", href: () => "#/settings/model" },
  limit: { label: "Raise the limit", href: () => "#/settings/spend" },
  connection: { label: "Open the connection", href: (f) => `#/connections?connect=${encodeURIComponent(f.connection ?? "")}` },
};

export const stoppedFix = (f: Pick<RunFailure, "fix" | "connection">): { label: string; href: string } | null =>
  f.fix === "retry" ? null : { label: FIX[f.fix].label, href: FIX[f.fix].href(f) };

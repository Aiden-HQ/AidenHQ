// A service's mark on a white chip (a brand mark keeps its colours in both themes), or its letters when we have none.
import logos from "./logos.json";
import { Monogram } from "./ui";

const LOGOS: Record<string, { w: number; h: number; body: string }> = logos;

export function Logo({ name, logo }: { name: string; logo?: string }) {
  const icon = logo ? LOGOS[logo] : undefined;
  if (!icon) return <Monogram name={name} size={32} />;
  // The body is the pinned icon package's own SVG, cut at build time into logos.json.
  return (
    <span className="svc-logo" aria-hidden>
      <svg viewBox={`0 0 ${icon.w} ${icon.h}`} width="20" height="20" dangerouslySetInnerHTML={{ __html: icon.body }} />
    </span>
  );
}

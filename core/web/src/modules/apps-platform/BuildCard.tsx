import { STAGES, STAGE_WORD, buildWords, needsYou } from "./apps-model";
import type { BuildRow } from "../../types";
import { Monogram, Tile } from "../../ui";
import "./apps.css";

/** A build under way (an app, or a teammate being hired): its stage as four steps, and what it needs from the owner when it does. */
export function BuildCard({ b, href }: { b: BuildRow; href: string }) {
  const at = STAGES.indexOf(b.stage);
  const needs = needsYou(b);
  return (
    <div className="apps-card apps-card-build">
      <Tile
        href={href}
        name={b.name}
        title={b.title}
        face={<Monogram name={b.name} size={40} />}
        status={<span className={`apps-sub${needs ? " needs" : ""}`}>{needs ?? buildWords(b)}</span>}
        facts={
          <div className="apps-stages" role="img" aria-label={`Stage ${at + 1} of 4: ${STAGE_WORD[b.stage]}`}>
            {STAGES.map((s, i) => <i key={s} className={i <= at ? "on" : undefined} />)}
            {STAGES.map((s, i) => <span key={s} className={i === at ? "now" : undefined}>{STAGE_WORD[s]}</span>)}
          </div>
        }
      />
    </div>
  );
}

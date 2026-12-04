// A teammate's Model card (web/src/Teammate.tsx): its current model in short form, and a Change link to the existing
// Settings → Model editor; an agent without a model of its own says so rather than showing a blank.
import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelCard } from "../../web/src/Teammate";
import type { RosterAgent } from "../../web/src/types";

const agent = (model: string | null): RosterAgent => ({
  id: "a1", key: "iris", name: "Iris", title: "App builder", system: false,
  department: { id: "eng", name: "Engineering", order: 0 },
  teammate: { job: "App builder", sample: "Build me an app", staff: [], controls: [], face: null },
  model, reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, schedules: [], lastRunAt: null, lastRunStatus: null,
});

const html = (model: string | null) => renderToStaticMarkup(createElement(ModelCard, { a: agent(model) }));

describe("a teammate's Model card", () => {
  it("shows the model's short name and links to its settings editor", () => {
    const card = html("openrouter/~deepseek/deepseek-flash-latest");
    expect(card).toContain(">deepseek-flash</code>");
    expect(card).toContain('href="#/team/agents/iris/settings"');
    expect(card).toContain(">Change<");
  });

  it("names the default when the agent has no model of its own, and still links to settings", () => {
    const card = html(null);
    expect(card).toContain("the runner&#x27;s default");
    expect(card).toContain('href="#/team/agents/iris/settings"');
  });
});

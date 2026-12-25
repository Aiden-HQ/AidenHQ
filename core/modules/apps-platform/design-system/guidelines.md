# Guidelines

Apps are built on **shadcn/ui + Tailwind CSS** (Radix primitives, lucide icons) from the app starter, themed by this design
system. These are the **floors** every app meets. The look (layout, navigation, colour, type, density, depth, motion) is
the designer's, made for each app's people and job. What blocks a pull request is in `review-checklist.md`.

## Design for the job

- **Start from the people and the job:** who uses this, what they come to do, what they must see first. Every screen
  answers one main question and makes its next step obvious.
- **Truthful:** show what the data supports; unknown stays unknown, and a derived fact links to its source.
- **A redesign may change what the screen does:** drop, merge or add when that serves people better, and list what
  changed. A restyle keeps everything people could see and do.
- **A new app, screen or major UI change starts with a plan and mockup,** and the build matches it. Small edits go straight
  to the build.

## Words and motion

- **Buttons say what happens:** a verb plus its object ("Save changes", "Invite teammate"). Headings name what the section
  holds ("Open invoices"). Copy is in the plain voice of a colleague.
- **Motion is quiet feedback:** a button steps on hover and presses to scale .985 for 90ms (`--duration-press`); a card
  inside a link lifts 1px with a soft shadow; a focus ring is 3px. Enters ease out (`--ease-out`) over `--duration`; exits
  take the shorter `--duration-exit`.
- **Reduced motion keeps what it can:** fades, colour and shadow changes, the press and small lifts stay; large movement
  goes (slides over about 8px, parallax, loops, big scale-ins). Size a slide as `calc(24px * var(--motion-distance))`.

## Floors

- **Readable contrast in both themes** and a clear focus ring on everything interactive.
- **Every page and opened item has its own URL:** a click, Back, Forward and reload all show the same thing with its
  filters. Details open in a `Sheet` (or a page when long) at `?item=…`, added with `push`; Back closes it and the list
  keeps its scroll.
- **Times in the viewer's own zone:** the server stores and sends instants (ISO 8601 with `Z`, or epoch ms) and the browser
  formats them. A calendar date (a due day) stays a date.
- **Empty, loading and error states** for every data view, written for that view, where the content would be. Empty: what
  goes here and the one action that fills it (after filtering: nothing matches, and Clear filters). Loading: a skeleton
  shaped like the content. Error: what went wrong, what was kept, and Try again.

## Clarity

The owner's rule: simple to understand, high contrast, a visible call to action, low noise. Each is checkable on a
screenshot.

- **Simple to understand:** plain words a non-technical person follows; things named by what people recognise.
- **High contrast:** text meets WCAG AA (4.5:1, or 3:1 for large text); icons, control borders and focus rings 3:1; in light
  and dark, tinted callouts included; disabled controls are exempt.
- **One visible primary action:** a screen with a next step has one filled button for it (solid fill, weight 600, taller
  than the rest), visible without hover and disabled until it can run; other actions are quiet (secondary, ghost, link). A
  screen with nothing to do has none.
- **Low noise:** each fact said once, in one sentence. Raw ids, hashes and internal names sit in a tooltip or details area.
  Colour and emphasis go to what needs attention; calm states are plain text.

## The stack

- **Colours from the theme's names** (`bg-background`, `text-muted-foreground`, `bg-primary`, `text-danger`, `bg-chart-1`…)
  so light and dark both work. `tokens.css` and `shadcn.css` stay as vendored; re-theme in the app's `theme.css`.
- **A strict CSP:** scripts and styles come from the app itself, with the nonce.
- **The starter's blocks, shells and presets are a menu.** Where shadcn lacks a component, take it from Origin UI
  (`originui.com`, MIT). Motion comes from CSS and the theme's tokens; charts from the starter.
- A component two apps change the same way moves into the starter. A theme change keeps every palette and preset readable
  in light and dark, and the catalog (`bun run catalog`) clean in `ui-review`.

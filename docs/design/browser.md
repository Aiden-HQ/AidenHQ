# The live browser

One real browser on the owner's server, with one profile, that allowed agents use and the owner can watch and take over. Module
`core/modules/browser` (official, off until the owner turns it on, a preview). Paths are relative to it. Its image, screen and browser start
and stop also serve the calls module (`docs/design/calls-service.md`), in a container and with a profile of its own.

## Who may use it

Agents act as the owner on the sites they signed in to, with no check on each step. So every agent tool is owner-granted
(`docs/design/work.md`, "Tools the owner grants directly"): the owner turns the module on and gives it to an agent on that agent's
page, and it works only in the owner's own work, in every autonomy mode. The page's five actions are `owner_only`.

## Who has it

- One stored row (`control`, `src/store.ts`) says who holds the browser: nobody, a task, or the owner on one page (`viewer`). Every
  change of holder raises `generation`. The row is the truth; `sync` (`src/control.ts`) brings the service to it through `/control`,
  and the service refuses anything asked under an older generation, so a late step never acts for a holder that lost the browser.
- The first step of a task takes a free browser. Another task's step is refused with why, and the task waits on the current turn; it is woken when the
  turn ends. The browser is given back by `browser_finish`, when the task ends or moves on, and after 5 idle minutes.
- The owner's Take control stops the step in flight before it gives input to that page. Control ends with Done, or 10 minutes after
  the page was last open (`browser_state` with its `viewer` is what says it is).
- `browser_hand_to_owner` asks the owner on the task (`owner.ask`), frees the control and keeps the browser for them for an hour. Done,
  Skip, a reply in words, the hour, the task's end and a browser that starts again each end it once. The outcome stays owed to
  the task until it is told. An owner at work when the hour ends is not cut off.
- A press carries the generation its page saw. One that no longer applies changes nothing and answers with the state now.

## What may have happened

A step goes to the service once, under its write's effect key. No answer, or an answer that says the end is not known, is recorded as
`unknown`, never repeated, and shown on the page (`uncertain`) until the next step that ends well, whoever makes it. The task is told to look at the page and settle it.

## Starting again

- A browser that starts again (a new `instanceId`) ends the holder and any open question as interrupted, and
  raises the generation, so a page that saw the last one changes nothing in the new one.
- A kernel that starts again (`kernel.boot`) drops the holder, so control is asked for again, and wakes who waited. An open question stays: the
  page it is about is still there.
- What failed to be told (the service down, a crash) is done by the work pass: at once on `browser.due`, else each minute.

## What is kept

A step's arguments, typed text included, are kept in the write record and the run's record like any tool's: the agent wrote them, and
the owner can read them there. They are in no log line, event or message of the module. Passwords and codes are the owner's to type,
on the page, where the kernel records nothing.

## The owner's page

The Board draws it (`docs/design/board-ui.md`); the module's `pages` entry names only its tools. The live screen is noVNC over the
kernel's relay (`/api/sockets/browser/browser/screen?viewer=...`, `src/board/sockets.ts`): the owner's session and the Board's own
Origin, a socket the enabled module declares, the service credential added on the private side, closed on sign-out, expiry or the
module going off. The service passes input only from the viewer that holds control. The page's viewer id lasts as long as its tab, so a
reload keeps control. It does not list the tasks waiting their turn: the module's state does not carry them.

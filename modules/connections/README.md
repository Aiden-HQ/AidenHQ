# connections

## What it does

Runs the one connector service every remote MCP connection goes through: Glean, Lightdash, any module's `upstream:`
declaration, and the connections you add from Settings, Connections. It keeps each connection's sign-in and key, and
serves it to agents only through the kernel's grants, tools and review tiers.

## Connect

Nothing to connect here. Each connection has its own Connect (a `board.signins` entry) or key.

## What agents get

Nothing directly: it has no connection of its own. A module's `upstream:` connection (`modules/glean`,
`modules/lightdash`) or a connection you add is routed to it, and its grants are the same as any connection's.

## New installs

In the default bundle, and required by every module that declares `upstream:`. It starts one small container with
outbound network access and no published port; nothing is called until a connection is in use.

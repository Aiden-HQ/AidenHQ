# Agent instructions

See [CLAUDE.md](CLAUDE.md) for the repository layout, build and test commands and the deploy flow, and
the conventions ([code](docs/conventions-code.md), [design](docs/conventions-design.md) and [safety and delivery](docs/conventions-safety-delivery.md)): each rule has an id such as `[R:code.no-any]`, cited and never copied.

The live product is `core/` (`core/CLAUDE.md`). `kernel/`, `modules/` and `services/` are the retired legacy tree: a PR that edits them
fails the `legacy-tree` check unless it carries the `legacy` label (a deliberate patch of a legacy release). See "Where the product lives" in CLAUDE.md.

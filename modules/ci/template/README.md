# App CI template

Every app repo's CI comes from `.github/` here: the workflow on the self-hosted runners, the AI code review and its gate, and
the supply-chain checks (canonical here, in `.github/supply-chain/`; the product's own CI runs these copies).
An `apt install pkg=version` needs a line above it saying where the pin is dated from: `# apt-source: debian bookworm` (the
distro's own pockets) or `# apt-source: https://repo.example/apt stable main` (a repository: url, suite, component); `pins.ts` fails
without one and prints the line to add.
Apps start from the apps platform's starter (`modules/apps-platform/starter/`).

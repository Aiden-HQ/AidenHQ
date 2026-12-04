# App CI template

Every app repo's CI comes from `.github/` here: the workflow on the self-hosted runners, the AI code review and its gate, and
the supply-chain checks (canonical here, in `.github/supply-chain/`; the product's own CI runs these copies).
Apps start from the apps platform's starter (`modules/apps-platform/starter/`).

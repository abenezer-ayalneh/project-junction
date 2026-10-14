# Reproduce P05-C11 locally

Run from the repository root on the user's local machine. Required local PostgreSQL/Redis services and `.env` must be available. The integration runner rejects non-loopback PostgreSQL and owns disposable schemas; fixture identities are cleaned from the shared local auth schema. Do not use staging or remote services.

```sh
pnpm nx run-many -t build --projects=api,worker,web
pnpm nx run-many -t lint,typecheck,test --projects=contracts,platform-core,api,worker,web --parallel=3
```

For the recorded full regression plus real mixed-Purchase browser check, load `.env` into the child process and provide the installed local Playwright package:

```sh
MIXED_CHECKOUT_BROWSER_CHECK=1 \
AFTERCARE_ACCEPTANCE_CHECK=1 \
MIXED_CHECKOUT_EVIDENCE_DIR=docs/quality/evidence/phase-05-c11-2026-10-14/browser \
PLAYWRIGHT_MODULE_PATH=/Users/abeni/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs \
node --env-file=.env --input-type=module -e 'import {spawnSync} from "node:child_process"; process.exit(spawnSync("pnpm",["nx","run","platform-core:test-integration"],{stdio:"inherit",env:process.env}).status ?? 1)'
```

This includes every isolated PostgreSQL suite, local migration compatibility/populated upgrade/populated restore, built signed-cookie HTTP and actual-worker checks. The browser uses a fresh Microsoft Edge context and the actual loopback API; its route bridge supplies fixture authentication and the dynamic API port without replacing API responses.

```sh
node --env-file=.env tools/check-phase05-local-state.mjs
pnpm docs:check
pnpm contracts:check
```

C10's review/consent browser matrix is separately reproducible with `FOUNDATION_TEST_FILE=libs/platform-core/src/lib/verified-reviews.integration.ts`, `FOUNDATION_TEST_NAME='Phase 05 verified reviews'`, `AFTERCARE_BROWSER_CHECK=1`, the same local Playwright path and the same Nx integration target. Retention/provider/accessibility/security/recovery/public-release limits are in [acceptance-audit.md](acceptance-audit.md).

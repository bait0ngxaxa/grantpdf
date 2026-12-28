# GrantPDF CI

Pull requests to main run on opened, synchronize (new pushes), reopened and ready_for_review. Manual dispatch is available once the workflow is on the default branch. Runs share a concurrency group per PR or ref. Running jobs finish, while GitHub may supersede an older pending run.

Four parallel Ubuntu 24.04 jobs install from package-lock.json with npm ci. Only npm downloads are cached. Checkout credentials are discarded and the token only reads contents. No deployment or merge step runs.

| Required check | What to inspect on failure |
| --- | --- |
| Code Quality | Prisma validation and generation, ESLint, Next route types and strict tsc diagnostics |
| Unit Tests | First failed Vitest assertion, focused tests accidentally left enabled, V8 report |
| Full MySQL Integration | Container health, authenticated SQL probe, migration name, schema diff, service assertions |
| Production Build | First Next compilation, type or prerender error, including Linux path case |

## Local verification

Use Node 24.22.1 and npm 11 in a clean checkout without live environment files or exported credentials. For schema validation set DATABASE_URL to the unused placeholder in ci.yml (PowerShell uses $env:DATABASE_URL, POSIX shells use export). Run from the repository root.

```sh
npm ci
npm run ci:quality
npm run test:unit
npm run test:integration
npm run build
```

Quality runs prisma:validate, prisma:generate, lint and typecheck in sequence. Run npm run prisma:generate first when running other jobs independently. Typecheck regenerates route definitions. Use npm run test:unit -- tests/lib/resourceGuards.test.ts for focused work. Replace test:unit with test:coverage for CI parity. The existing test and watch commands still use the unit suite.

V8 reports text, JSON and HTML under coverage locally. The original 652 tests measured 70.87% statements, 57.34% branches, 70.18% functions and 73.01% lines on loaded files. These figures do not measure untouched modules. Track coverage of denied access and failed transactions before setting a ratcheting threshold. No live SMTP, Redis, storage service or browser E2E verification is implied.

## MySQL isolation

Use a local Linux Docker engine, including Docker Desktop on Windows or macOS. When Docker exists only in the default WSL distribution, set $env:GRANTPDF_WSL = "1" in PowerShell. Enable localhost forwarding. Use a local Docker context. No Compose stack or seed is needed.

The integration command opts into a new mysql:8.0 service container with random passwords, no shared mounts, a dynamic loopback port, utf8mb4_unicode_ci and Asia/Bangkok. The runner owns NODE_ENV=test, GRANTPDF_INTEGRATION=1, TEST_MYSQL_PORT, TEST_DATABASE_URL and the identical DATABASE_URL. It replaces inherited database values and clears REDIS_URL. Never supply a real URL. The guard checks the exact test account, host, port and grantpdf_ci name before Prisma runs and again in Vitest. Cleanup removes only the newly returned container ID, including its anonymous volume. After a hard interruption verify container identity before manual cleanup.

After Docker health and SELECT 1, the runner deploys the history before 20261228090000_add_project_version, fills it with synthetic rows, applies that migration and compares every row. It then recreates the database inside the same container. Prisma runs migrate deploy from empty and migrate diff against schema.prisma with nonzero exit on drift. Check the first failing migration and reproduce on a fresh container. Preserve published SQL. Reconcile schema metadata with intended defaults and index names or review a forward migration separately. Never substitute db push or reset. Serial *.mysql.ts tests use distinct synthetic owners. Test-only guard unit cases use *.test.ts.

CI sets TZ=Asia/Bangkok, NEXT_TELEMETRY_DISABLED=1 and PRISMA_SKIP_POSTINSTALL_GENERATE=1 for explicit generation. The unused DATABASE_URL outside integration satisfies Prisma parsing. Local fonts and dynamic routes allow a build without runtime secrets. If CI alone fails, check the job log for npm or Docker network errors, generated client availability and filesystem case. Review the first error before retrying.

## Manual merge

Protect main with a PR, the four exact GitHub Actions checks above, up-to-date branches, resolved conversations and blocks on deletion and force pushes. A solo maintainer can keep mandatory approvals at zero. After human review, verify the current head and all four successful conclusions, resolve discussions and merge manually. A pending, skipped or cancelled check is insufficient. Recheck after every push.

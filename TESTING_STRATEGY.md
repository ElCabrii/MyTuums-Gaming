# Testing strategy

The goal is confidence per unit of maintenance cost and feedback time, not
coverage. The rules are those of MyTuums.

## Verification levels

| Command            | What it runs                                                  | Needs  |
| ------------------ | ------------------------------------------------------------- | ------ |
| `pnpm test:unit`   | unit tests                                                    | Node   |
| `pnpm verify:fast` | build, lint, typecheck, format check, unit tests              | Node   |
| `pnpm verify:ci`   | `verify:fast` plus the migration metadata check               | Node   |
| `pnpm verify`      | `verify:ci` plus the Postgres suites. Run it before finishing | Docker |

`pnpm verify` starts the test databases itself. To run the Postgres suites alone, run
`pnpm db:test:setup` once, then `pnpm test:integration`, which covers `packages/db`
and `apps/gaming-api`. They use Postgres on `55442` and PgBouncer on `55443`; each
test file creates and drops its own `*_test` database.

## Layers

Use the cheapest layer that can catch the failure.

1. **Unit** (`*.test.ts`): rules, parsers, codecs and schemas. No database, no network.
2. **Integration** (`*.int.test.ts`): real Postgres 18, and PgBouncer where pooling
   is the point. Migrations, grants, transactions, races.
3. **Artifact**: what the build produced. `apps/gaming-api/tests/worker.int.test.ts`
   calls the built Worker over RPC inside workerd. The `stats-web` tests run its
   handler over the built assets: status codes, headers, CSP and refusals.

Tests also read the `wrangler*.jsonc` files: names, bindings, props and logging.

No test reaches a live provider. The loopback mock stands in for Steam and IGDB: on
`:3019` for local development, on a free port in tests.

## Critical behaviors

1. A provider proof is accepted once, only for the return address that asked for it.
2. An account another user holds is refused, never transferred.
3. An unlink beats a late link.
4. Unknown, private, paused and opted-out profiles answer the same `404`.
5. No ID, display name, provider URL or secret reaches a log.
6. A private Steam library is hidden at once, and hidden playtime never overwrites
   known playtime.
7. A database URL for another service, branch or environment is refused.
8. The contract that MyTuums vendored is the one this repository serves.

## When to write a test

Write one when it protects a critical behavior, a public contract, an integration
boundary, a security, concurrency or data-integrity property, or a regression that
happened. Do not write one for coverage or to repeat an assertion from a lower
layer.

- Test observable behavior, not private helpers, call order or mocks.
- For a bug, reproduce it at the cheapest reliable layer first and name the issue.
- No snapshots of structured data. No fixture or factory before setup repeats.
- Fix a flaky test at its source. Never add a retry.

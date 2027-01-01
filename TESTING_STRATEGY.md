# Testing strategy

The goal is confidence per unit of maintenance cost and feedback time, not
coverage. The rules are those of MyTuums.

## Verification levels

| Command            | What it runs                                                                                               | Needs  |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | ------ |
| `pnpm test:unit`   | unit tests                                                                                                 | Node   |
| `pnpm verify:fast` | documentation, build, lint, typecheck, format check, unit tests                                            | Node   |
| `pnpm verify:ci`   | `verify:fast` plus the migration metadata check                                                            | Node   |
| `pnpm verify`      | `verify:ci`, the size of the Workers, the Postgres suites and the end-to-end test. Run it before finishing | Docker |

`pnpm verify` starts the test databases itself. To run the Postgres suites alone, run
`pnpm db:test:setup` once, then `pnpm test:integration`, which covers `packages/db`,
`apps/gaming-api` and `apps/gaming-ingest`, or `pnpm test:e2e`. Each test file creates and drops its own
`*_test` database.

They use Postgres on `55442` and PgBouncer on `55443`. To run two checkouts at the same
time, give one its own ports, and so its own containers:

```bash
export PG_TEST_PORT=55452 PGBOUNCER_TEST_PORT=55453
pnpm verify
docker compose -p mytuums-gaming-test-55452-55453 -f packages/db/compose.dev.yml down
```

## Layers

Use the cheapest layer that can catch the failure.

1. **Unit** (`*.test.ts`): rules, parsers, codecs and schemas. No database, no network.
2. **Integration** (`*.int.test.ts`): real Postgres 18, and PgBouncer where pooling
   is the point. Migrations, grants, transactions, races.
3. **Artifact**: what the build produced. The `stats-web` tests run its handler over the
   built assets: status codes, headers, CSP and refusals. The `gaming-ingest` tests run its
   Durable Object, its queues and its Workflow in workerd.
4. **End to end** (`e2e/three-workers.test.ts`): the three built Workers in one workerd, bound as
   they are deployed, over real Postgres and PgBouncer. Only for what needs several Workers or
   workerd itself. It takes about 25 seconds: five for the health check to expire, and nine for Dota 2's one call a second.

A public page is also opened in a real browser after a visual change, with `check:pages`
([how](apps/stats-web/CONTEXT.md#commands)). That one is not part of `pnpm verify`.

Tests also read the `wrangler*.jsonc` files: names, bindings, props and logging.

No test reaches a live provider. The loopback mock stands in for Steam, Riot, FACEIT and IGDB: on
`:3019` for local development, on a free port in tests.

## Critical behaviors

1. A provider proof is accepted once, only for the return address that asked for it.
2. An account another user holds is refused, never transferred.
3. An unlink beats a late link.
4. Unknown, private, paused and opted-out profiles answer the same `404`.
5. No ID, display name, provider URL or secret reaches a log.
6. The first sync that reads a Steam library as private hides it, and hidden playtime
   never overwrites known playtime.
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

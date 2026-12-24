# Repository agent instructions

How agents work in MyTuums-Gaming. [TRD.md](TRD.md) holds the approved design;
[CONTEXT.md](CONTEXT.md) maps the repository.

## Workflow

1. Read [TRD.md](TRD.md), then [CONTEXT.md](CONTEXT.md) to find the workspace that
   owns the change and its invariants.
2. Inspect the code, configuration, tests and working tree before editing.
   Preserve unrelated changes.
3. Make the smallest coherent change that solves the task. A change to
   architecture, significant dependencies, the data model, hosting or the API
   contract updates `TRD.md` in the same PR.
4. Test observable behavior at the lowest practical layer.
5. Run the narrowest check while iterating, then `pnpm verify`. Report any check
   that could not run.

## Repository guardrails

- Keep strict TypeScript, ESLint and the Oxlint anti-slop rules intact; fix the
  code rather than weakening or suppressing a rule.
- Never hand-format. Run `pnpm format`; `pnpm lint` does not check formatting.
- Never log an ID of a person or an account, a display name, a URL with its query
  string, SQL or a secret. Log only through `@mytuums-gaming/observability`.
- Never call a live Steam, Riot or IGDB API from a test. Use the loopback mock.
- Never call a provider inside a database transaction or while holding a
  database connection.
- Never store a MyTuums user ID here. `linkId` is the only shared identifier.
- Never store a raw provider payload or a user's provider token.
- After editing `packages/contract/src`, run `pnpm format`, then
  `pnpm contract:hash`. Changes are additive; a breaking one needs a V2 service.
- Apply schema changes only through committed migrations. Never run
  `drizzle-kit push`.
- Creating a paid resource, deploying, or touching hosted Cloudflare or
  PlanetScale needs the owner's explicit approval.
- Keep credentials and `.env` contents out of source, logs and reports.
- Before you follow a skill in `.agents/skills`, read
  [SOURCES.md](.agents/skills/SOURCES.md): it says where this repository differs.
  Use the installed packages and the local copies. Never run a remote `@next` or
  `@latest` install that a skill mentions, or fetch its `main` URLs: both can change
  after our review.

## Tests

The rules are in [TESTING_STRATEGY.md](TESTING_STRATEGY.md). In short: a test
protects an invariant, a contract, a boundary, a security property or a real
regression. No tests for coverage, no snapshots, no retries to hide a flake.

## Completion

A change is complete when the behavior works through its caller-visible interface,
`pnpm format` has been run, `pnpm verify` passes, generated files match their
sources, and the report lists what changed, what was run and what remains.

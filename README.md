# MyTuums-Gaming

The gaming companion to [MyTuums](https://mytuums.com): linked Steam and Riot
accounts, libraries, ranks and match history, plus the public stats site at
`stats.mytuums.com`.

The repository holds its foundation so far: tooling, the shared RPC contract and
the logging rules. The Workers, the database and the provider clients are
placeholders. [TRD.md](TRD.md) describes what is being built and why. Agents start
at [AGENTS.md](AGENTS.md).

## Setup

You need Node 24 (`.nvmrc`) and pnpm 12.

```bash
pnpm install
pnpm verify:ci
```

## Commands

| Command                                     | What it does                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| `pnpm build`                                | typechecks source-only packages and dry-runs the Worker bundles              |
| `pnpm lint` · `pnpm typecheck`              | Oxlint, ESLint and TypeScript                                                |
| `pnpm format`                               | Prettier; checked separately from `pnpm lint`                                |
| `pnpm test:unit`                            | unit tests                                                                   |
| `pnpm verify:fast` · `verify:ci` · `verify` | narrowest to widest gate ([levels](TESTING_STRATEGY.md#verification-levels)) |
| `pnpm contract:hash`                        | records the hash of `packages/contract/src` after a change                   |

`pnpm db:generate`, `db:test:setup`, `dev:db:down` and `dev:db:reset` call scripts
that arrive with `packages/db`; until then they fail.

## Documentation

| Document                                   | Answers                                     |
| ------------------------------------------ | ------------------------------------------- |
| [TRD.md](TRD.md)                           | what are we building, and what was decided? |
| [CONTEXT.md](CONTEXT.md)                   | where does this change go?                  |
| [AGENTS.md](AGENTS.md)                     | how should an agent work here?              |
| [TESTING_STRATEGY.md](TESTING_STRATEGY.md) | does this need a test, and at which layer?  |

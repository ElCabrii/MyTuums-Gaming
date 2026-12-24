# `.github`

One workflow, `workflows/ci.yml`, runs on every pull request to `main` and every push to it.
It deploys nothing: only the owner deploys ([how](../docs/operations.md#deploy)).

| Job               | Runs                                                                   |
| ----------------- | ---------------------------------------------------------------------- |
| `Verify`          | `pnpm verify:ci`, then `pnpm check:bundles`                            |
| `Postgres suites` | `pnpm db:test:setup`, then `pnpm test:integration` and `pnpm test:e2e` |

## Invariants

- **The deploy CLI looks for these two names** on the commit it deploys. Renaming or adding
  a job means the same change to `CI_CHECKS` in `packages/db/scripts/deploy.ts`. Until then
  every production deploy stops.
- **`pnpm verify` runs the same commands**, so a failure can be repeated on any machine.
- **No job holds a secret** or reaches Steam, IGDB, Cloudflare or a hosted database. The
  token may only read the repository, and checkout does not keep it.
- **An action is pinned to a full commit**, with its version in a comment.
- **A new push to a pull request cancels its older run.** On `main`, a run that has started
  always finishes.

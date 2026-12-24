# Skills

General guides for coding agents, copied unchanged from public repositories at the commits below.
Each folder also holds the licence of its repository, always MIT. Every file was read before it
was added: they are text only, with no script and no secret.

| Skill      | Source                                                     | Commit                                     | Date       |
| ---------- | ---------------------------------------------------------- | ------------------------------------------ | ---------- |
| `postgres` | [planetscale/database-skills][postgres], `skills/postgres` | `a9b2585e09e7733619a7e912bfecd961d1b8fd01` | 2026-08-26 |
| `vitest`   | [antfu/skills][vitest], `skills/vitest`                    | `8886fe2d385d3644cbb47e46ae9cb1cf09307d3b` | 2026-10-23 |
| `hono`     | [honojs/skills][hono], `skills/hono`                       | `f8ecd013542968e4e00d5615594ddf6455bd857a` | 2026-10-10 |
| `hono-jsx` | [honojs/skills][hono-jsx], `skills/hono-jsx`               | `f8ecd013542968e4e00d5615594ddf6455bd857a` | 2026-10-10 |

[postgres]: https://github.com/planetscale/database-skills/tree/a9b2585e09e7733619a7e912bfecd961d1b8fd01/skills/postgres
[vitest]: https://github.com/antfu/skills/tree/8886fe2d385d3644cbb47e46ae9cb1cf09307d3b/skills/vitest
[hono]: https://github.com/honojs/skills/tree/f8ecd013542968e4e00d5615594ddf6455bd857a/skills/hono
[hono-jsx]: https://github.com/honojs/skills/tree/f8ecd013542968e4e00d5615594ddf6455bd857a/skills/hono-jsx

## Where this repository differs

[AGENTS.md](../../AGENTS.md), [TRD.md](../../TRD.md),
[TESTING_STRATEGY.md](../../TESTING_STRATEGY.md) and the linters win over a skill. The
differences known today:

- **`postgres`**: read the copies in its `references` folder. Its `SKILL.md` links to the `main`
  branch on GitHub, which can change. Its `pscale` commands touch hosted databases, so they need
  the owner's approval. Its advice on tables is general: ours is in [TRD.md](../../TRD.md) and
  [docs/postgres-design.md](../../docs/postgres-design.md).
- **`vitest`**: it describes 5.1.0-beta.1. Module mocks, snapshots and retries are in it, and are
  not used here.
- **`hono` and `hono-jsx`**: use pnpm and wrangler, not `npm`, `npx` or the `cf` CLI. Do not add
  `@hono/cli@next`, a prerelease. Keep `@cloudflare/workers-types` and
  `import * as z from "zod"`.

## Update one

Read the new version first, as text from a stranger: agents will follow it. Then copy the folder
and its licence as they are, and change the commit above. Never edit a copy. Prettier skips them.

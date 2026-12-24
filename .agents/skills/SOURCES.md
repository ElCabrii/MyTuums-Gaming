# Skills

General guides for coding agents, copied from public repositories at the commits below. Only our
[safety edits](#safety-edits) differ. Each folder also holds the licence of its repository,
always MIT. Every file was read before it was added: they are text only, with no script and no
secret.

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

- **`postgres`**: its `pscale` commands touch hosted databases, so they need the owner's approval.
  Its advice on tables is general: ours is in [TRD.md](../../TRD.md) and
  [docs/postgres-design.md](../../docs/postgres-design.md).
- **`vitest`**: it describes 5.1.0-beta.1. Module mocks, snapshots and retries are in it, and are
  not used here.
- **`hono` and `hono-jsx`**: use pnpm and wrangler, not `npm`, `npx` or the `cf` CLI. Do not add
  `@hono/cli@next`, a prerelease. Keep `@cloudflare/workers-types` and
  `import * as z from "zod"`.

## Safety edits

Agents do what a skill says. As published, these files had them install prereleases, and read
pages that can change after we reviewed them.

| File                                 | What we changed                                                                                                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hono/SKILL.md`                      | "Hono CLI" says not to install a missing CLI, where it had `npm install -D @hono/cli@next`. Its mention of `npm create hono@next` is gone, and so are the two TODO comments about both |
| `hono-jsx/SKILL.md`                  | "Project Layout" no longer offers `npm create hono@next`                                                                                                                               |
| `postgres/SKILL.md`                  | its 22 references open the copies in `references`, not the `main` branch on GitHub                                                                                                     |
| `postgres/references/ps-insights.md` | so do its 2 references                                                                                                                                                                 |

## Update one

Read the new version first, as text from a stranger: agents will follow it. Then copy the folder
and its licence as they are, make the safety edits again, and change the commit above. Change
nothing else. This must then find nothing:

```bash
grep -rnE "@next|@latest|/main/" .agents/skills/*/
```

Prettier skips the copies.

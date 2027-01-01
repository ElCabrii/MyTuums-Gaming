# `packages/contract`

The Zod schemas and types of both RPC services, the gate for public pages and the
stats URL codec. MyTuums holds a copy of `src`. The design is in
[TRD.md](../../TRD.md), "API contract".

| File                       | Owns                                                                      |
| -------------------------- | ------------------------------------------------------------------------- |
| `src/rpc.ts`               | what methods share: `Call`, binding props, `RpcResult`, pages and cursors |
| `src/gaming-internal.ts`   | the methods MyTuums calls: each one's input, result and errors            |
| `src/stats-public.ts`      | the methods `stats-web` calls, and what a public page may hold            |
| `src/dto.ts`               | the values that cross a binding                                           |
| `src/cs2.ts`               | the same for Counter-Strike 2 on FACEIT: numbers, maps, nicknames         |
| `src/dota2.ts`             | the same for Dota 2 on Steam: matches, and the numbers of the last 50     |
| `src/publication.ts`       | `publicationDecision()`: which pages are public, and which are indexed    |
| `src/url.ts`               | locales, regions, Riot ID slugs, paths of profiles, matches and opt-outs  |
| `scripts/contract-hash.ts` | the hash of `src`, tests excluded                                         |
| `contract-hash.json`       | the recorded version and hash                                             |

## Invariants

- **MyTuums copies `src` byte for byte**, as `packages/gaming-contract`. Every edit
  changes the hash, a comment included, and MyTuums then needs the new copy.
- **`src` imports only `zod`, as `import * as z from "zod"`.** `import { z }` puts all
  of Zod in every Worker that uses the contract, its messages in every language
  included: about 560 KiB before minification.
- **Changes are additive.** The two sides deploy at different times, so a breaking
  change needs a second service, `GamingInternalServiceV2`.
- **A new value of an enum in an answer goes live in MyTuums first**, such as a provider or an error
  code. MyTuums refuses the whole answer over one that it does not know, so the other accounts of that
  person vanish too. A new optional field is safe: it is dropped. So `chesscom` is in the contract since
  `1.6.0` and `faceit` since `1.7.0`, before Gaming can link such an account.
- **An expected failure is a returned code**, listed with its method. A throw always
  means that the infrastructure failed.
- **`gamingInternalPhase1bContract` and `statsPublicPhase1bContract` are apart** from the methods
  that are served today, and optional in the service types. Join them once every caller has them.
- **No `linkId` reaches `stats-web`.** A match card there has none, and parsing strips one.
- **The `reason` of `publicationDecision()` stays inside Gaming**: showing it would
  reveal an opt-out.

## Commands

| Command                                            | What it does                                      |
| -------------------------------------------------- | ------------------------------------------------- |
| `pnpm contract:hash`                               | records the new hash; run `pnpm format` before it |
| `pnpm --filter @mytuums-gaming/contract test:unit` | also fails while the recorded hash is an old one  |

// The repository's single ESLint flat config: every package lints against it
// through turbo's `lint` task. The type-aware promise rules are the point.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.turbo/**",
      "**/.wrangler/**",
      "apps/stats-web/src/paraglide/**",
      "packages/db/drizzle-pg/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/require-await": "error",
      // `z` as one object keeps all of Zod in the bundle, every language included.
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ImportDeclaration[source.value='zod'] > :matches(ImportDefaultSpecifier, ImportSpecifier[imported.name='z'])",
          message: 'Use `import * as z from "zod"`, so a Worker bundles only what it uses.',
        },
      ],
    },
  },
  // Every Worker bundles observability, and it decides what may be logged, so it
  // imports nothing but its own files.
  {
    files: ["packages/observability/src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\./[a-z-]+\\.js$|vitest$)",
              message: "packages/observability must stay dependency-free and browser-safe.",
            },
          ],
        },
      ],
    },
  },
  // MyTuums vendors packages/contract/src byte for byte, so it may need only Zod.
  {
    files: ["packages/contract/src/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\./[a-z0-9-]+\\.js$|zod$)",
              message: "packages/contract/src is vendored into MyTuums: import only zod.",
            },
          ],
        },
      ],
    },
  },
  // The block below refuses the same two to stats-web, with the packages they belong to.
  {
    files: ["apps/{gaming-api,gaming-ingest}/src/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@mytuums-gaming/((db|gaming-ingest)/testing|providers/mock-server)$",
              message: "Test helpers stay out of a deployed Worker.",
            },
          ],
        },
      ],
    },
  },
  // The one public Worker holds no database URL and no provider secret.
  {
    files: ["apps/stats-web/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@mytuums-gaming/(db|providers|gaming-api|gaming-ingest)(/|$)",
              message: "stats-web is public: it reaches data only through StatsPublicService.",
            },
          ],
        },
      ],
    },
  },
);

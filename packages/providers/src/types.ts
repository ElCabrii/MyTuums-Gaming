/** The names `@mytuums-gaming/observability` accepts as `provider`. */
export type ProviderName = "steam" | "riot" | "igdb" | "chesscom";

/** An answer from the provider. A provider that gave no usable answer throws `ProviderError`. */
export type Lookup<T> =
  { status: "found"; value: T } | { status: "private" } | { status: "missing" };

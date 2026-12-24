/** The names `@mytuums-gaming/observability` accepts as `provider`. */
export type ProviderName = "steam" | "riot" | "igdb";

/** 1: the publisher's official API. 2: a third party's documented API. 3: unofficial, isolated. */
export type ComplianceTier = 1 | 2 | 3;

/** What this service may do with a provider, not everything its API offers. */
export interface ProviderAdapter {
  provider: ProviderName;
  complianceTier: ComplianceTier;
  /** May look up an account nobody has linked. */
  supportsPublicLookup: boolean;
  supportsLibrary: boolean;
  supportsMatches: boolean;
  supportsRanks: boolean;
}

/** An answer from the provider. A provider that gave no usable answer throws `ProviderError`. */
export type Lookup<T> =
  { status: "found"; value: T } | { status: "private" } | { status: "missing" };

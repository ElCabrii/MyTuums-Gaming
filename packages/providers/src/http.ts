import type * as z from "zod";
import type { ProviderName } from "./types.js";

export type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export type ProviderErrorCode =
  | "UNAUTHORIZED"
  | "RATE_LIMITED"
  | "SERVER_ERROR"
  | "REDIRECTED"
  | "TIMEOUT"
  | "NETWORK"
  | "TOO_LARGE"
  | "BAD_RESPONSE";

/** `count` calls within `windowSeconds`: at most (a limit), or so far (its count). */
export interface RateLimitBucket {
  count: number;
  windowSeconds: number;
}

/** What Riot says of its limits with each answer. A header that is absent or malformed is left out. */
export interface RiotRateLimits {
  /** For every method of this key together, on this host. */
  appRateLimit?: RateLimitBucket[];
  appRateLimitCount?: RateLimitBucket[];
  /** For this method alone, on this host. */
  methodRateLimit?: RateLimitBucket[];
  methodRateLimitCount?: RateLimitBucket[];
}

/** Which limit a Riot 429 is about. Only "application" stops the other methods too. */
export type RateLimitType = "application" | "method" | "service";

interface ProviderFailure extends RiotRateLimits {
  provider: ProviderName;
  /** A fixed name such as "GetOwnedGames", never a URL or an ID. */
  operation: string;
  code: ProviderErrorCode;
  status?: number;
  /** At most a day, whatever the provider asks for. */
  retryAfterSeconds?: number;
  /** Riot only, and always set on its 429. */
  rateLimitType?: RateLimitType;
}

/**
 * Carries only the fixed fields above. It has no `cause`: the text of a fetch,
 * JSON or Zod error can quote the URL, and Steam's holds the API key.
 */
export class ProviderError extends Error implements ProviderFailure {
  readonly provider: ProviderName;
  readonly operation: string;
  readonly code: ProviderErrorCode;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly rateLimitType?: RateLimitType;
  readonly appRateLimit?: RateLimitBucket[];
  readonly appRateLimitCount?: RateLimitBucket[];
  readonly methodRateLimit?: RateLimitBucket[];
  readonly methodRateLimitCount?: RateLimitBucket[];

  constructor(failure: ProviderFailure) {
    const { provider, operation, code, status } = failure;
    super(`${provider} ${operation} failed: ${code}${status === undefined ? "" : ` (${status})`}`);
    this.name = "ProviderError";
    this.provider = provider;
    this.operation = operation;
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = failure.retryAfterSeconds;
    this.rateLimitType = failure.rateLimitType;
    this.appRateLimit = failure.appRateLimit;
    this.appRateLimitCount = failure.appRateLimitCount;
    this.methodRateLimit = failure.methodRateLimit;
    this.methodRateLimitCount = failure.methodRateLimitCount;
  }
}

export interface ProviderRequest {
  provider: ProviderName;
  /** A fixed name such as "GetOwnedGames", never a URL or an ID: it is put in errors. */
  operation: string;
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** Covers the whole exchange, body included. */
  timeoutMs: number;
  /** Counted on the decompressed bytes as they arrive. */
  maxBytes: number;
  /** One more status whose body is an answer, such as the 400 of an OAuth token endpoint. */
  acceptStatus?: number;
  fetchImpl?: FetchImpl;
}

const MAX_RETRY_AFTER_SECONDS = 86_400;

function codeForStatus(status: number): ProviderErrorCode {
  if (status >= 300 && status < 400) return "REDIRECTED";
  if (status === 401 || status === 403) return "UNAUTHORIZED";
  if (status === 429) return "RATE_LIMITED";
  return status >= 500 ? "SERVER_ERROR" : "BAD_RESPONSE";
}

const BUCKETS = /^\d{1,9}:\d{1,9}(?:,\d{1,9}:\d{1,9})*$/;

/** Reads "20:1,100:120": 20 calls in 1 second, and 100 in 120. */
function parseBuckets(header: string | null): RateLimitBucket[] | undefined {
  const value = header?.replaceAll(" ", "") ?? "";
  if (!BUCKETS.test(value)) return undefined;
  return value.split(",").map((bucket) => {
    const [count, windowSeconds] = bucket.split(":").map(Number);
    return { count, windowSeconds };
  });
}

export function parseRiotRateLimitHeaders(headers: Headers): RiotRateLimits {
  return {
    appRateLimit: parseBuckets(headers.get("x-app-rate-limit")),
    appRateLimitCount: parseBuckets(headers.get("x-app-rate-limit-count")),
    methodRateLimit: parseBuckets(headers.get("x-method-rate-limit")),
    methodRateLimitCount: parseBuckets(headers.get("x-method-rate-limit-count")),
  };
}

/** Riot counts a call whatever came of it, so an error carries the limits too. */
const rateLimitsOf = (provider: ProviderName, headers: Headers) =>
  provider === "riot" ? parseRiotRateLimitHeaders(headers) : undefined;

/** Riot leaves the header out when the service behind the API refused, not its edge. */
function rateLimitTypeOf(headers: Headers): RateLimitType {
  const type = headers.get("x-rate-limit-type")?.toLowerCase();
  return type === "application" || type === "method" ? type : "service";
}

/** Returns the body and headers of a 2xx answer, or throws a `ProviderError`. Never follows a redirect. */
export async function fetchCappedResponse({
  provider,
  operation,
  url,
  method = "GET",
  headers,
  body,
  timeoutMs,
  maxBytes,
  acceptStatus,
  fetchImpl = fetch,
}: ProviderRequest): Promise<{ text: string; status: number; headers: Headers }> {
  const signal = AbortSignal.timeout(timeoutMs);
  const transportError = () =>
    new ProviderError({ provider, operation, code: signal.aborted ? "TIMEOUT" : "NETWORK" });

  let response: Response;
  try {
    response = await fetchImpl(url, { method, headers, body, redirect: "manual", signal });
  } catch {
    throw transportError();
  }

  const { status } = response;
  if (!response.ok && status !== acceptStatus) {
    response.body?.cancel().catch(() => {});
    const retryAfter = response.headers.get("retry-after") ?? "";
    throw new ProviderError({
      provider,
      operation,
      code: codeForStatus(status),
      status,
      retryAfterSeconds: /^\d+$/.test(retryAfter)
        ? Math.min(Number(retryAfter), MAX_RETRY_AFTER_SECONDS)
        : undefined,
      rateLimitType:
        provider === "riot" && status === 429 ? rateLimitTypeOf(response.headers) : undefined,
      ...rateLimitsOf(provider, response.headers),
    });
  }
  if (response.body === null) return { text: "", status, headers: response.headers };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        return { text: text + decoder.decode(), status, headers: response.headers };
      }
      const bytes: unknown = chunk.value;
      if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected bytes.");
      size += bytes.byteLength;
      if (size > maxBytes) break;
      text += decoder.decode(bytes, { stream: true });
    }
  } catch {
    throw transportError();
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new ProviderError({
    provider,
    operation,
    code: "TOO_LARGE",
    status,
    ...rateLimitsOf(provider, response.headers),
  });
}

/** Returns the body of a 2xx answer, or throws a `ProviderError`. Never follows a redirect. */
export async function fetchCappedText(request: ProviderRequest): Promise<string> {
  return (await fetchCappedResponse(request)).text;
}

/** `fetchCappedResponse`, parsed by `schema`. Any other shape is a `BAD_RESPONSE`. */
export async function fetchCappedJsonResponse<T>({
  schema,
  ...request
}: ProviderRequest & { schema: z.ZodType<T> }): Promise<{ data: T; headers: Headers }> {
  const { text, headers } = await fetchCappedResponse(request);
  try {
    return { data: schema.parse(JSON.parse(text)), headers };
  } catch {
    const { provider, operation } = request;
    throw new ProviderError({
      provider,
      operation,
      code: "BAD_RESPONSE",
      ...rateLimitsOf(provider, headers),
    });
  }
}

/** `fetchCappedText`, parsed by `schema`. Any other shape is a `BAD_RESPONSE`. */
export async function fetchCappedJson<T>(
  request: ProviderRequest & { schema: z.ZodType<T> },
): Promise<T> {
  return (await fetchCappedJsonResponse(request)).data;
}

/** Postgres text cannot hold a NUL. Every name a provider sends goes through this. */
export const stripNul = (text: string) => text.replaceAll("\0", "");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Throws unless `url` is plain HTTP on this machine. Every endpoint override goes
 * through it, so no setting can send a credential or a proof to another host.
 */
export function assertLoopbackOrigin(url: string): void {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed?.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error("A provider endpoint override must be an http:// loopback URL.");
  }
}

import { isDatabaseCode, safeErrorDetails } from "./errors.js";
import { sanitizeRoutePath } from "./route.js";
import { isCodeWord } from "./words.js";

const EVENTS = [
  "rpc_completed",
  "rpc_failed",
  "link_completed",
  "steam_sync_completed",
  "steam_sync_failed",
  "steam_cron_completed",
  "provider_call_failed",
  "stats_request_completed",
  "stats_request_failed",
  "riot_ingest_completed",
  "riot_ingest_failed",
  "riot_rate_limited",
  "riot_backfill_step",
  "faceit_sync_completed",
  "faceit_sync_failed",
  "dota2_sync_completed",
  "dota2_sync_failed",
  "opt_out_completed",
  "opt_out_replay_completed",
  "opt_out_replay_failed",
  "public_profile_served",
  "environment_mismatch",
  "db_query_failed",
  "db_slow_query",
] as const;
const LEVELS = ["info", "warn", "error"] as const;
const SERVICES = ["gaming-api", "gaming-ingest", "stats-web"] as const;
const CALLERS = ["core-app", "core-jobs", "stats-web"] as const;
const PROVIDERS = ["steam", "riot", "igdb", "chesscom", "faceit"] as const;
const SYNC_SCOPES = [
  "profile",
  "library",
  "achievements",
  "riot_account",
  "lol",
  "tft",
  "faceit",
  "dota2",
] as const;

export type ObservabilityEventName = (typeof EVENTS)[number];
export type ObservabilityService = (typeof SERVICES)[number];

/**
 * One queryable log line. The fields are closed on purpose: there is none for a
 * link ID, SteamID, PUUID, display name, URL, message or secret.
 */
export interface ObservabilityEvent {
  event: ObservabilityEventName;
  level: (typeof LEVELS)[number];
  service: ObservabilityService;
  /** The UUID minted per request, never an ID of a person or an account. */
  requestId?: string;
  /** Logged as a template; query strings and player names are dropped. */
  route?: string;
  /** An HTTP or RPC method name. */
  method?: string;
  /** A fixed name such as "select", never SQL. */
  operation?: string;
  /** "ok", or the error code the caller received. */
  outcome?: string;
  /** Which part of the environment tuple differed, e.g. "database_name". */
  check?: string;
  caller?: (typeof CALLERS)[number];
  provider?: (typeof PROVIDERS)[number];
  scope?: (typeof SYNC_SCOPES)[number];
  created?: boolean;
  cacheHit?: boolean;
  status?: number;
  durationMs?: number;
  /** Accounts, games or rows handled. */
  count?: number;
  failures?: number;
  errorClass?: string;
  dbCode?: string;
  appCode?: string;
}

/** A failure event before its level and its error's details are filled in. */
export type BackendFailure = Omit<
  ObservabilityEvent,
  "level" | "errorClass" | "dbCode" | "appCode"
>;

type EventValue = string | number | boolean | undefined;

/** The checked line a sink receives. */
export interface SafeEvent {
  [field: string]: string | number | boolean;
}

/** `console`, or a stand-in. A plain Node process needs one that writes `JSON.stringify(event)`. */
export interface EventSink {
  log(event: SafeEvent): void;
  warn(event: SafeEvent): void;
  error(event: SafeEvent): void;
}

type FieldCheck = (value: EventValue) => boolean;

const oneOf =
  (allowed: readonly string[]): FieldCheck =>
  (value) =>
    allowed.some((item) => item === value);
const text =
  (isSafe: (value: string) => boolean): FieldCheck =>
  (value) =>
    value === String(value) && isSafe(value);
const flag: FieldCheck = (value) => value === true || value === false;
/** Below a billion, so a Steam or Discord ID passed as a number is refused. */
const measure: FieldCheck = (value) => value === Number(value) && value >= 0 && value < 1e9;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Types stop at the build; these run on every value. A new field must bring its own check. */
const FIELD_CHECKS = {
  event: oneOf(EVENTS),
  level: oneOf(LEVELS),
  service: oneOf(SERVICES),
  requestId: text((value) => UUID.test(value)),
  route: text((value) => value === sanitizeRoutePath(value)),
  method: text(isCodeWord),
  operation: text(isCodeWord),
  outcome: text(isCodeWord),
  check: text(isCodeWord),
  caller: oneOf(CALLERS),
  provider: oneOf(PROVIDERS),
  scope: oneOf(SYNC_SCOPES),
  created: flag,
  cacheHit: flag,
  status: measure,
  durationMs: measure,
  count: measure,
  failures: measure,
  errorClass: text(isCodeWord),
  dbCode: text(isDatabaseCode),
  appCode: text(isCodeWord),
} satisfies Record<keyof ObservabilityEvent, FieldCheck>;

const CHECKS: ReadonlyMap<string, FieldCheck> = new Map(Object.entries(FIELD_CHECKS));

/**
 * Writes one event as an object, which Workers Logs indexes field by field.
 * "error" goes to `console.error`, which Workers Issues groups. A value that fails
 * its check is redacted, an unknown field is dropped, and a failing sink never
 * reaches the caller.
 */
export function emitStructuredEvent(event: ObservabilityEvent, sink: EventSink = console): void {
  try {
    const line = { ...event };
    if (line.route !== undefined) line.route = sanitizeRoutePath(line.route);
    const safe: SafeEvent = {};
    for (const [field, value] of Object.entries(line)) {
      const isSafe = CHECKS.get(field);
      if (isSafe && value !== undefined) safe[field] = isSafe(value) ? value : "[redacted]";
    }
    if (event.level === "error") sink.error(safe);
    else if (event.level === "warn") sink.warn(safe);
    else sink.log(safe);
  } catch {
    // Logging cannot replace the outcome it describes.
  }
}

/** Emits an error event carrying only the safe details of `cause`. */
export function reportBackendFailure(
  failure: BackendFailure,
  cause?: unknown,
  sink?: EventSink,
): void {
  const event: ObservabilityEvent = { ...failure, level: "error" };
  if (cause !== undefined) {
    const { status, ...details } = safeErrorDetails(cause);
    Object.assign(event, details);
    event.status ??= status;
  }
  emitStructuredEvent(event, sink);
}

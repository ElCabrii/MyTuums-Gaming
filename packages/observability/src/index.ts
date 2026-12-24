/**
 * What MyTuums-Gaming may write to Cloudflare Logs and Issues. Browser-safe and
 * dependency-free; every value passes a check here before it is logged.
 */
export { sanitizeRoutePath } from "./route.js";
export { safeErrorDetails, type SafeErrorDetails } from "./errors.js";
export {
  emitStructuredEvent,
  reportBackendFailure,
  type BackendFailure,
  type EventSink,
  type ObservabilityEvent,
  type ObservabilityEventName,
  type ObservabilityService,
  type SafeEvent,
} from "./events.js";
export { createDatabaseQueryTracer } from "./database.js";

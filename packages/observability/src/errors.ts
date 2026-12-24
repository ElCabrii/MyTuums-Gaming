import { isCodeWord } from "./words.js";

export interface SafeErrorDetails {
  errorClass: string;
  /** A SQLSTATE, or the driver's errno when the connection failed. */
  dbCode?: string;
  appCode?: string;
  status?: number;
}

/** SQLSTATEs such as 23505 and 57014, or errnos such as ECONNREFUSED; not Node's ERR_*. */
const DATABASE_CODE = /^(?:(?=.*\d)[0-9A-Z]{5}|E(?!RR_)[A-Z_]{3,20})$/;
const APP_CODE = /^[A-Z][A-Z_]{1,39}$/;
/** Wrappers nest: an application error, then Drizzle's, then the driver's. */
const MAX_CAUSES = 4;

export const isDatabaseCode = (text: string) => DATABASE_CODE.test(text);

function errorClass(error: Error): string {
  // node-postgres names every error "error"; the class says more.
  const names = [error.name, error.constructor.name];
  return names.find((name) => isCodeWord(name) && name.toLowerCase() !== "error") ?? "Error";
}

function httpStatus(error: Error): number | undefined {
  const status = "status" in error ? Number(error.status) : 0;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

/** The class, codes and status of an error. Its message, stack, SQL and values never leave here. */
export function safeErrorDetails(cause: unknown): SafeErrorDetails {
  const details: SafeErrorDetails = { errorClass: "Error" };
  try {
    if (!(cause instanceof Error)) return details;
    details.errorClass = errorClass(cause);
    const status = httpStatus(cause);
    if (status !== undefined) details.status = status;

    let current: Error = cause;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
      const code = "code" in current ? String(current.code) : "";
      if (depth === 0 && status !== undefined && APP_CODE.test(code) && isCodeWord(code)) {
        details.appCode = code;
      } else if (isDatabaseCode(code)) {
        details.dbCode = code;
        break;
      }
      if (!(current.cause instanceof Error)) break;
      current = current.cause;
    }
  } catch {
    // A hostile getter or toString cannot break the caller's error handling.
  }
  return details;
}

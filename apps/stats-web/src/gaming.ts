import type { Call } from "@mytuums-gaming/contract";
import { reportBackendFailure } from "@mytuums-gaming/observability";

const UNAVAILABLE = { ok: false, error: { code: "UNAVAILABLE" } } as const;

/**
 * One call to gaming-api, with its answer parsed. Whatever goes wrong on the way is "UNAVAILABLE":
 * a method that is missing, throws, answers too late or answers something else.
 */
export async function ask<Answer>(
  { method, requestId, timeoutMs }: { method: string; requestId: string; timeoutMs: number },
  result: { parse: (answer: Answer) => Answer },
  send: (call: Call) => Promise<Answer> | undefined,
): Promise<Answer | typeof UNAVAILABLE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // gaming-api stops at the deadline by itself. This is for when it cannot answer at all.
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("gaming-api did not answer.")), timeoutMs);
  });
  try {
    const deadline = new Date(Date.now() + timeoutMs).toISOString();
    const answer = send({ requestId, deadline });
    if (!answer) throw new Error("gaming-api has no such method, or no binding.");
    return result.parse(await Promise.race([answer, timeout]));
  } catch (error) {
    reportBackendFailure({ event: "rpc_failed", service: "stats-web", method, requestId }, error);
    return UNAVAILABLE;
  } finally {
    clearTimeout(timer);
  }
}

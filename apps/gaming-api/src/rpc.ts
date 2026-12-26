import {
  callSchema,
  gamingInternalPropsSchema,
  statsPublicPropsSchema,
  type Call,
  type GamingInternalProps,
  type RpcResult,
  type StatsPublicProps,
} from "@mytuums-gaming/contract";
import {
  DeadlinePassed,
  EnvironmentMismatchError,
  withGamingDb,
  type Transaction,
} from "@mytuums-gaming/db";
import { emitStructuredEvent, reportBackendFailure } from "@mytuums-gaming/observability";
import type { ProviderError } from "@mytuums-gaming/providers";
import { sql } from "drizzle-orm";
import * as z from "zod";
import { readConfig, type GamingBindings, type GamingConfig, type GamingEnv } from "./config.js";

export type CallerProps = GamingInternalProps | StatsPublicProps;
const callerPropsSchema = z.union([gamingInternalPropsSchema, statsPublicPropsSchema]);

/** What the caller sees when the infrastructure failed. The cause is only in our logs. */
export class RpcFailure extends Error {
  constructor(method: string) {
    super(`gaming-api failed to answer ${method}.`);
    this.name = "RpcFailure";
  }
}

export interface RpcContext {
  config: GamingConfig;
  bindings: GamingBindings;
  call: Call;
}

export const failure = <const Code extends string>(code: Code, retryAfterSeconds?: number) => ({
  ok: false as const,
  error: { code, retryAfterSeconds },
});
export const success = <T>(data: T) => ({ ok: true as const, data });

export function reportMismatch(check: string, requestId?: string): void {
  emitStructuredEvent({
    event: "environment_mismatch",
    level: "error",
    service: "gaming-api",
    check,
    requestId,
  });
}

export function reportProviderFailure(error: ProviderError, requestId?: string): void {
  emitStructuredEvent({
    event: "provider_call_failed",
    level: "warn",
    service: "gaming-api",
    provider: error.provider,
    operation: error.operation,
    outcome: error.code,
    status: error.status,
    requestId,
  });
}

/**
 * One transaction that verifies the caller's deadline right before it commits: past it,
 * the caller has given up and may already have told the user that nothing happened.
 */
export function commitInTime<T>(
  context: RpcContext,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return withGamingDb(context, (db) =>
    db.transaction(async (tx) => {
      const result = await work(tx);
      // Last, so that time spent waiting for a lock counts.
      const { rows } = await tx.execute<{ in_time: boolean }>(
        sql`select clock_timestamp() < ${context.call.deadline}::timestamptz as in_time`,
      );
      if (!rows[0]?.in_time) throw new DeadlinePassed();
      return result;
    }),
  );
}

/**
 * Checks who calls, from which environment and with what, runs the method, and logs
 * its outcome. An expected failure is returned, a passed deadline included. Anything
 * else is logged and thrown again without its message, which the caller's Worker
 * would log.
 */
export async function runRpc<Input extends z.ZodType, T, E extends string>(
  {
    env,
    props,
    method,
    callers,
    input: inputSchema,
    writes = false,
  }: {
    env: GamingEnv;
    /** From the binding, so a wrong deployment can put anything here. */
    props: CallerProps;
    method: string;
    callers: readonly CallerProps["caller"][];
    input: Input;
    /** Refused while MAINTENANCE_MODE is "writes-blocked". */
    writes?: boolean;
  },
  call: Call,
  input: z.input<Input>,
  run: (context: RpcContext, input: z.output<Input>) => Promise<RpcResult<T, E>>,
): Promise<RpcResult<T, E>> {
  const started = Date.now();
  const caller = callerPropsSchema.safeParse(props).data;
  const parsedCall = callSchema.safeParse(call).data;
  const event = {
    service: "gaming-api",
    method,
    caller: caller?.caller,
    requestId: parsedCall?.requestId,
  } as const;

  const answer = async (): Promise<RpcResult<T, E>> => {
    const config = readConfig(env);
    if (caller?.environment !== config.ENVIRONMENT) {
      reportMismatch("caller_environment", event.requestId);
      return failure("UNAVAILABLE");
    }
    if (!callers.includes(caller.caller) || !parsedCall) return failure("INVALID_ARGUMENT");
    const parsedInput = inputSchema.safeParse(input);
    if (!parsedInput.success) return failure("INVALID_ARGUMENT");
    if (writes && config.MAINTENANCE_MODE === "writes-blocked") return failure("MAINTENANCE");
    return run({ config, bindings: env, call: parsedCall }, parsedInput.data);
  };

  let result: RpcResult<T, E>;
  try {
    result = await answer();
  } catch (error) {
    if (error instanceof EnvironmentMismatchError) {
      reportMismatch(error.check, event.requestId);
    } else if (!(error instanceof DeadlinePassed)) {
      reportBackendFailure(
        { ...event, event: "rpc_failed", durationMs: Date.now() - started },
        error,
      );
      throw new RpcFailure(method);
    }
    result = failure("UNAVAILABLE");
  }
  emitStructuredEvent({
    ...event,
    event: "rpc_completed",
    level: "info",
    outcome: result.ok ? "ok" : result.error.code,
    durationMs: Date.now() - started,
  });
  return result;
}

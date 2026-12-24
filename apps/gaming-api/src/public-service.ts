import type { StatsPublicProps, StatsPublicService } from "@mytuums-gaming/contract";
import { DatabaseError } from "@mytuums-gaming/db";
import { reportBackendFailure } from "@mytuums-gaming/observability";
import { sql } from "drizzle-orm";
import * as z from "zod";
import type { GamingEnv } from "./config.js";
import { withGamingDb } from "./db-guard.js";
import { failure, runRpc, success } from "./rpc.js";

/** What `StatsPublicService` answers. Phase 1A has only `health`. */
export function createPublicService(env: GamingEnv, props: StatsPublicProps): StatsPublicService {
  return {
    health: (call) =>
      runRpc(
        { env, props, method: "health", callers: ["stats-web"], input: z.undefined() },
        call,
        undefined,
        async (context) => {
          try {
            await withGamingDb(context, (db) => db.execute(sql`select 1`));
            return success({ status: "ok" as const });
          } catch (error) {
            if (!(error instanceof DatabaseError)) throw error;
            const { requestId } = context.call;
            reportBackendFailure(
              { event: "rpc_failed", service: "gaming-api", method: "health", requestId },
              error,
            );
            return failure("UNAVAILABLE");
          }
        },
      ),
  };
}

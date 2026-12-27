import { DurableObject } from "cloudflare:workers";
import { RateLimiter, type Lease, type LeaseRequest, type LimitReport } from "./limiter.js";

/**
 * The one place that counts the calls of one key to one Riot host. The object's name says both, such
 * as "tft:europe" (`LimiterName`). It sets no
 * alarm and no timer, so an idle one is evicted and costs nothing.
 */
export class RateLimitCoordinator extends DurableObject {
  readonly #limiter: RateLimiter;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    sql.exec("create table if not exists checkpoint (id integer primary key, state text not null)");
    const [saved] = sql.exec<{ state: string }>("select state from checkpoint").toArray();
    this.#limiter = new RateLimiter(
      // An answer leaves only once this write is on disk, so a grant is never ahead of its save.
      (state) => sql.exec("insert or replace into checkpoint (id, state) values (1, ?)", state),
      saved?.state,
      Date.now(),
    );
  }

  acquire(request: LeaseRequest): Lease {
    return this.#limiter.acquire(request, Date.now());
  }

  report(report: LimitReport): void {
    this.#limiter.report(report, Date.now());
  }
}

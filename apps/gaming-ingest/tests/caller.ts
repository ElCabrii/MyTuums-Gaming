import type { Lease, LeaseRequest, LimitReport } from "../src/limiter.js";

// Stands in for the Workflow and the queue consumers in front of `RateLimitCoordinator`. A stub
// that the test itself held would keep the object from being evicted.

export type CoordinatorCall = { acquire: LeaseRequest } | { report: LimitReport };
interface Coordinator {
  acquire(request: LeaseRequest): Promise<Lease>;
  report(report: LimitReport): Promise<void>;
}
interface Env {
  RATE_LIMITS: { getByName(host: string): Coordinator };
}

export default {
  async fetch(request: Request, env: Env) {
    // SAFETY: only `coordinator.test.ts` calls this Worker, with exactly this shape.
    const { host, call } = (await request.json()) as { host: string; call: CoordinatorCall };
    const coordinator = env.RATE_LIMITS.getByName(host);
    if ("acquire" in call) return Response.json(await coordinator.acquire(call.acquire));
    await coordinator.report(call.report);
    return Response.json(null);
  },
};

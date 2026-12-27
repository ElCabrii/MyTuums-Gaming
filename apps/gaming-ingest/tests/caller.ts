import type { Lease, LeaseRequest, LimitReport } from "../src/limiter.js";

// Stands in for the Workflow and the queue consumers in front of `RateLimitCoordinator`. A stub
// that the test itself held would keep the object from being evicted.

export type CoordinatorCall = { acquire: LeaseRequest } | { report: LimitReport };
interface Coordinator {
  acquire(request: LeaseRequest): Promise<Lease>;
  report(report: LimitReport): Promise<void>;
}
interface Env {
  RATE_LIMITS: { getByName(name: string): Coordinator };
}

export default {
  async fetch(request: Request, env: Env) {
    // SAFETY: only `coordinator.test.ts` calls this Worker, with exactly this shape.
    const { name, call } = (await request.json()) as { name: string; call: CoordinatorCall };
    const coordinator = env.RATE_LIMITS.getByName(name);
    if ("acquire" in call) return Response.json(await coordinator.acquire(call.acquire));
    await coordinator.report(call.report);
    return Response.json(null);
  },
};

interface Invocation {
  binding: string;
  method: string;
  args: string[];
}
type Service = Record<string, (...args: string[]) => Promise<string>>;

/** Stands in for MyTuums and stats-web: only a Worker can call through a binding with props. */
export default {
  async fetch(request: Request, env: Record<string, Service>): Promise<Response> {
    // SAFETY: only worker.int.test.ts calls this, with these three fields.
    const { binding, method, args } = (await request.json()) as Invocation;
    return Response.json(await env[binding]?.[method]?.(...args));
  },
};

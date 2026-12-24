/** Placeholder until the RPC entrypoints land. This Worker has no public HTTP surface. */
export default {
  fetch: () => new Response(null, { status: 404 }),
} satisfies ExportedHandler;

import type { RiotSyncMessage } from "@mytuums-gaming/gaming-ingest/messages";
import type { GamingBindings } from "../src/config.js";

/** The queue and the bucket in memory. The real ones are in `e2e/three-workers.test.ts`. */
export function fakeBindings() {
  const sent: RiotSyncMessage[] = [];
  const journal = new Map<string, string>();
  /** A test can put a failure, or something that happens in between, in front of either. */
  const before = { send: () => Promise.resolve(), put: () => Promise.resolve() };
  const bindings: GamingBindings = {
    INTERACTIVE_QUEUE: {
      async sendBatch(messages) {
        await before.send();
        sent.push(...messages.map(({ body }) => body));
      },
    },
    STATE_BUCKET: {
      async put(key, value) {
        await before.put();
        journal.set(key, value);
        return {};
      },
      list({ prefix, cursor = "" }) {
        // One at a time, so that every test with two entries turns a page.
        const [key, next] = [...journal.keys()]
          .filter((name) => name.startsWith(prefix) && name > cursor)
          .sort();
        const objects = key === undefined ? [] : [{ key }];
        return Promise.resolve({ objects, truncated: next !== undefined, cursor: key });
      },
      delete(keys) {
        for (const key of keys) journal.delete(key);
        return Promise.resolve();
      },
    },
  };
  return { sent, journal, before, bindings };
}

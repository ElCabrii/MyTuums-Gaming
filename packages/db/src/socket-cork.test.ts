import { Duplex } from "node:stream";
import pg from "pg";
import { expect, test } from "vitest";
import { addCork, corkClientSocket, type CorkableSocket } from "./socket-cork.js";

/** Like pg-cloudflare's socket: it can write, but not cork. */
function workerSocket() {
  const writes: string[] = [];
  const socket: CorkableSocket = {
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk).toString());
      callback?.();
      return true;
    },
    destroy() {
      return this;
    },
    emit: () => true,
  };
  return { socket: addCork(socket), writes };
}

test("messages written while corked leave as one write, then their callbacks run", () => {
  const { socket, writes } = workerSocket();
  let called = 0;
  socket.cork?.();
  for (const part of ["P", "B", "D", "E", "S"]) socket.write(part, "utf8", () => (called += 1));
  expect({ writes, called }).toEqual({ writes: [], called: 0 });
  socket.uncork?.();
  expect({ writes, called }).toEqual({ writes: ["PBDES"], called: 5 });
  socket.write("Q");
  expect(writes).toEqual(["PBDES", "Q"]);
});

test.each([
  ["has no cork", { cork: undefined, uncork: undefined }],
  // As a later pg-cloudflare may. A `Duplex` brings its own.
  ["can cork", {}],
])("node-postgres gives up in time on a socket that never opens and %s", async (_name, corks) => {
  // Like pg-cloudflare's while TCP or TLS gets no answer: `destroy` ends in no "close".
  const socket = Object.assign(new Duplex(), corks, {
    connect() {},
    setNoDelay() {},
    destroy() {
      return this;
    },
  });
  const client = new pg.Client({ stream: () => socket, connectionTimeoutMillis: 20 });
  corkClientSocket(client);
  await expect(client.connect()).rejects.toThrow("terminated");
  await client.end();
});

test("a Node socket keeps its own cork", () => {
  const client = new pg.Client({});
  corkClientSocket(client);
  expect(Object.hasOwn(client.connection.stream, "cork")).toBe(false);
});

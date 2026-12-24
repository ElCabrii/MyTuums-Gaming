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

test("a Node socket keeps its own cork", () => {
  const client = new pg.Client({});
  corkClientSocket(client);
  expect(Object.hasOwn(client.connection.stream, "cork")).toBe(false);
});

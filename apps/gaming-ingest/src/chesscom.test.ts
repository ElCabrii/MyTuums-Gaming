import { expect, test } from "vitest";
import { lanePauseSeconds } from "./chesscom.js";

test.each([
  ["a 429 that says for how long", 429, 120, 120],
  ["a 429 without a number of seconds", 429, undefined, 300],
  ["a 429 that asks for a day", 429, 86_400, 3600],
  ["a 403, whatever it says", 403, 7200, 300],
  ["a 503 that says for how long", 503, 60, 60],
  ["a 503 that does not", 503, undefined, 0],
  ["another failure, whatever it says", 500, 7200, 0],
  ["no answer at all", undefined, undefined, 0],
])("Chess.com is left alone after %s", (_name, status, retryAfterSeconds, seconds) => {
  expect(lanePauseSeconds({ status, retryAfterSeconds })).toBe(seconds);
});

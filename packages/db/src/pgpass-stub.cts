import type { ClientConfig } from "pg";

/**
 * Takes the place of `pgpass`, which `pg` loads only when a URL has no password, to look for one in
 * a file. A Worker has no such file, and `pg` then refuses to connect.
 */
function noPassword(_connection: ClientConfig, done: (password?: string) => void): void {
  done();
}
// CommonJS, because `pg` calls what `require` returns.
export = noPassword;

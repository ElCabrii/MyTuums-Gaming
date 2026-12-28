import type { Context, MiddlewareHandler } from "hono";
import type { StatsEnv } from "./env.js";
import type { PageContext } from "./site.js";

/** What the handler gives each request. */
export type AppEnv = {
  Bindings: {
    requestId: string;
    /** Work that may end after the answer. */
    waitUntil: (work: Promise<unknown>) => void;
  };
};
export type AppContext = Context<AppEnv>;
export type Page = Parameters<Context["html"]>[0];

/** What the pages that ask gaming-api need, in one language. */
export type LiveSite = {
  context: PageContext;
  gaming: StatsEnv["GAMING_PUBLIC"];
  send: (c: AppContext, page: Page, status?: 200 | 429 | 503) => Response | Promise<Response>;
  notFound: (c: AppContext) => Response | Promise<Response>;
  /** 429 for a visitor who asked too often, 503 when gaming-api does not answer. */
  unavailable: (c: AppContext, status?: 429 | 503) => Response | Promise<Response>;
};

/** For pages about one person, and the redirects to them: kept nowhere and listed nowhere. */
export const unlisted: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header("cache-control", "private, no-store");
  c.header("x-robots-tag", "noindex, nofollow");
};

/** Every browser sends `Origin` with a POST. There is no cookie, so this is the whole defence. */
export const sameOrigin =
  (origin: string): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    if (c.req.header("origin") !== origin) return c.text("Forbidden", 403);
    await next();
  };

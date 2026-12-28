import { optOutPath, statsPublicPhase1bContract as contract } from "@mytuums-gaming/contract";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientRateLimitBucket } from "./client-ip.js";
import type { StatsEnv } from "./env.js";
import { ask } from "./gaming.js";
import { OptOutConfirmPage, OptOutResultPage } from "./pages/opt-out-callback.js";
import { sameOrigin, unlisted, type AppContext, type AppEnv, type LiveSite } from "./routes.js";

const START_TIMEOUT_MS = 5000;
/** Gaming asks Riot twice, then writes. */
const REDEEM_TIMEOUT_MS = 12_000;
/** Riot's code has 4096 characters at most, and a form can write each as three. */
const MAX_FORM_BYTES = 16 * 1024;

/** The opt-out through Riot's sign-in, in one language. While that is closed, it has no address. */
export function addOptOut(
  pages: Hono<AppEnv>,
  site: LiveSite & { refreshLimit: StatsEnv["REFRESH_LIMIT"] },
) {
  const { context, gaming, refreshLimit, send } = site;
  if (!context.isRiotLive) return;
  const { locale, origin } = context;
  const [start, callback] = [optOutPath("start"), optOutPath("callback")];

  const result = (
    c: AppContext,
    status: Parameters<typeof OptOutResultPage>[0]["status"],
    code: 200 | 429 | 503 = status === "unavailable" ? 503 : 200,
  ) => send(c, <OptOutResultPage {...context} status={status} />, code);
  /** What Riot's redirect brought, or null: a person who presses Cancel there comes without a code. */
  const readProof = (code?: string | null, state?: string | null) =>
    contract.completeOptOut.input.safeParse({ code, state }).data ?? null;

  pages.get(start, unlisted, async (c) => {
    const call = { method: "beginOptOut", requestId: c.env.requestId, timeoutMs: START_TIMEOUT_MS };
    const answer = await ask(call, contract.beginOptOut.result, (options) =>
      gaming?.beginOptOut?.(options, { locale }),
    );
    return answer.ok ? c.redirect(answer.data.authorizeUrl, 302) : result(c, "unavailable");
  });

  // Changes nothing: a browser or a scanner may open this address by itself.
  pages.get(callback, unlisted, (c) => {
    // The address holds Riot's code, which goes to no other site. Under "no-referrer" the form
    // would send `Origin: null`, and be refused.
    c.header("referrer-policy", "same-origin");
    const proof = readProof(c.req.query("code"), c.req.query("state"));
    return proof ? send(c, <OptOutConfirmPage {...context} {...proof} />) : result(c, "invalid");
  });

  pages.post(
    callback,
    unlisted,
    sameOrigin(origin),
    bodyLimit({ maxSize: MAX_FORM_BYTES, onError: (c) => c.text("Payload too large", 413) }),
    async (c) => {
      const form = new URLSearchParams(await c.req.text());
      const proof = readProof(form.get("code"), form.get("state"));
      if (!proof) return result(c, "invalid");
      // Anyone can get a state, and each code tried is a call to Riot with our client.
      const key = `opt-out:${clientRateLimitBucket(c.req.header("cf-connecting-ip"))}`;
      // A Worker without the binding refuses everyone.
      if (!(await refreshLimit?.limit({ key }))?.success) {
        c.header("retry-after", "60");
        return result(c, "unavailable", 429);
      }
      const { requestId } = c.env;
      const call = { method: "completeOptOut", requestId, timeoutMs: REDEEM_TIMEOUT_MS };
      const answer = await ask(call, contract.completeOptOut.result, (options) =>
        gaming?.completeOptOut?.(options, proof),
      );
      return result(c, answer.ok ? answer.data.status : "unavailable");
    },
  );
}

import {
  faceitOptOutPath,
  optOutPath,
  optOutStateLocale,
  statsPublicPhase1bContract as contract,
} from "@mytuums-gaming/contract";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientRateLimitBucket } from "./client-ip.js";
import type { StatsEnv } from "./env.js";
import { ask } from "./gaming.js";
import {
  OptOutConfirmPage,
  OptOutResultPage,
  type OptOutProvider,
} from "./pages/opt-out-callback.js";
import { sameOrigin, unlisted, type AppContext, type AppEnv, type LiveSite } from "./routes.js";

const START_TIMEOUT_MS = 5000;
/** Gaming asks the provider twice, then writes. */
const REDEEM_TIMEOUT_MS = 12_000;
/** A code has 4096 characters at most, and a form can write each as three. */
const MAX_FORM_BYTES = 16 * 1024;

/** The opt-out through one provider's sign-in, in one language. While that is closed, it has no address. */
export function addOptOut(
  pages: Hono<AppEnv>,
  site: LiveSite & { provider: OptOutProvider; refreshLimit: StatsEnv["REFRESH_LIMIT"] },
) {
  const { context, gaming, provider, refreshLimit, send } = site;
  const isFaceit = provider === "faceit";
  if (!(isFaceit ? context.isFaceitLive : context.isRiotLive)) return;
  const { locale, origin } = context;
  const pathOf = isFaceit ? faceitOptOutPath : optOutPath;
  const [start, callback] = [pathOf("start"), pathOf("callback")];

  const result = (
    c: AppContext,
    page: typeof context,
    status: Parameters<typeof OptOutResultPage>[0]["status"],
    code: 200 | 429 | 503 = status === "unavailable" ? 503 : 200,
  ) => send(c, <OptOutResultPage {...page} {...{ provider, status }} />, code);
  /** What the provider's redirect brought. */
  const read = (query: URLSearchParams) => {
    const state = query.get("state") ?? undefined;
    const issuer = isFaceit ? (query.get("iss") ?? undefined) : undefined;
    const input = { provider, code: query.get("code"), state, issuer };
    return {
      /** Null for a person who pressed Cancel there, who comes without a code. */
      proof: contract.completeOptOut.input.safeParse(input).data ?? null,
      // FACEIT sends everybody to one address, so its state says which language to answer in.
      page: isFaceit ? { ...context, locale: optOutStateLocale(state) } : context,
    };
  };

  pages.get(start, unlisted, async (c) => {
    const call = { method: "beginOptOut", requestId: c.env.requestId, timeoutMs: START_TIMEOUT_MS };
    const answer = await ask(call, contract.beginOptOut.result, (options) =>
      gaming?.beginOptOut?.(options, { locale, provider }),
    );
    return answer.ok
      ? c.redirect(answer.data.authorizeUrl, 302)
      : result(c, context, "unavailable");
  });
  if (isFaceit && locale !== "en") return;

  // Changes nothing: a browser or a scanner may open this address by itself.
  pages.get(callback, unlisted, (c) => {
    // The address holds the provider's code, which goes to no other site. Under "no-referrer" the form
    // would send `Origin: null`, and be refused.
    c.header("referrer-policy", "same-origin");
    const { proof, page } = read(new URL(c.req.url).searchParams);
    if (!proof) return result(c, page, "invalid");
    return send(c, <OptOutConfirmPage {...page} {...proof} provider={provider} />);
  });

  pages.post(
    callback,
    unlisted,
    sameOrigin(origin),
    bodyLimit({ maxSize: MAX_FORM_BYTES, onError: (c) => c.text("Payload too large", 413) }),
    async (c) => {
      const { proof, page } = read(new URLSearchParams(await c.req.text()));
      if (!proof) return result(c, page, "invalid");
      // Anyone can get a state, and each code tried is a call to the provider with our client.
      const key = `opt-out:${clientRateLimitBucket(c.req.header("cf-connecting-ip"))}`;
      // A Worker without the binding refuses everyone.
      if (!(await refreshLimit?.limit({ key }))?.success) {
        c.header("retry-after", "60");
        return result(c, page, "unavailable", 429);
      }
      const { requestId } = c.env;
      const call = { method: "completeOptOut", requestId, timeoutMs: REDEEM_TIMEOUT_MS };
      const answer = await ask(call, contract.completeOptOut.result, (options) =>
        gaming?.completeOptOut?.(options, proof),
      );
      return result(c, page, answer.ok ? answer.data.status : "unavailable");
    },
  );
}

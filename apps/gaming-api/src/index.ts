import type {
  Call,
  GamingInternalProps,
  GamingInternalService as InternalContract,
  StatsPublicProps,
  StatsPublicService as PublicContract,
} from "@mytuums-gaming/contract";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { GamingEnv } from "./config.js";
import { runCron } from "./cron.js";
import { createInternalService } from "./internal-service.js";
import { createPublicService } from "./public-service.js";

type Input<Name extends keyof InternalContract> = Parameters<
  NonNullable<InternalContract[Name]>
>[1];

/** Bound by MyTuums only. RPC exposes prototype methods, hence one line for each. */
export class GamingInternalService
  extends WorkerEntrypoint<GamingEnv, GamingInternalProps>
  implements InternalContract
{
  readonly #service = createInternalService(this.env, this.ctx.props);

  beginLink(call: Call, input: Input<"beginLink">) {
    return this.#service.beginLink(call, input);
  }
  linkAccount(call: Call, input: Input<"linkAccount">) {
    return this.#service.linkAccount(call, input);
  }
  unlinkAccount(call: Call, input: Input<"unlinkAccount">) {
    return this.#service.unlinkAccount(call, input);
  }
  updateLinkPreferences(call: Call, input: Input<"updateLinkPreferences">) {
    return this.#service.updateLinkPreferences(call, input);
  }
  getUserGamingSummary(call: Call, input: Input<"getUserGamingSummary">) {
    return this.#service.getUserGamingSummary(call, input);
  }
  getSteamLibrary(call: Call, input: Input<"getSteamLibrary">) {
    return this.#service.getSteamLibrary(call, input);
  }
  requestRefresh(call: Call, input: Input<"requestRefresh">) {
    return this.#service.requestRefresh(call, input);
  }
  reconcileLinks(call: Call, input: Input<"reconcileLinks">) {
    return this.#service.reconcileLinks(call, input);
  }
}

/** Bound by stats-web only. */
export class StatsPublicService
  extends WorkerEntrypoint<GamingEnv, StatsPublicProps>
  implements PublicContract
{
  health(call: Call) {
    return createPublicService(this.env, this.ctx.props).health(call);
  }
}

/** This Worker has no public HTTP surface. */
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
  scheduled(_controller, env) {
    return runCron(env);
  },
} satisfies ExportedHandler<GamingEnv>;

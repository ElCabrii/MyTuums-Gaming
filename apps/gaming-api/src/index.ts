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
import { createInternalService, type Cs2InternalMethod } from "./internal-service.js";
import { createPublicService, type Cs2PublicMethod } from "./public-service.js";

type Input<Name extends keyof InternalContract> = Parameters<
  NonNullable<InternalContract[Name]>
>[1];
type PublicInput<Name extends Exclude<keyof PublicContract, "health">> = Parameters<
  NonNullable<PublicContract[Name]>
>[1];

/** Bound by MyTuums only. RPC exposes prototype methods, hence one line for each. */
export class GamingInternalService
  extends WorkerEntrypoint<GamingEnv, GamingInternalProps>
  implements Required<Omit<InternalContract, Cs2InternalMethod>>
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
  listRecentMatches(call: Call, input: Input<"listRecentMatches">) {
    return this.#service.listRecentMatches(call, input);
  }
  getMatchCard(call: Call, input: Input<"getMatchCard">) {
    return this.#service.getMatchCard(call, input);
  }
  getSharedMatches(call: Call, input: Input<"getSharedMatches">) {
    return this.#service.getSharedMatches(call, input);
  }
  getGameData(call: Call, input: Input<"getGameData">) {
    return this.#service.getGameData(call, input);
  }
  reconcileLinks(call: Call, input: Input<"reconcileLinks">) {
    return this.#service.reconcileLinks(call, input);
  }
}

/** Bound by stats-web only. */
export class StatsPublicService
  extends WorkerEntrypoint<GamingEnv, StatsPublicProps>
  implements Required<Omit<PublicContract, Cs2PublicMethod>>
{
  readonly #service = createPublicService(this.env, this.ctx.props);

  health(call: Call) {
    return this.#service.health(call);
  }
  resolveProfile(call: Call, input: PublicInput<"resolveProfile">) {
    return this.#service.resolveProfile(call, input);
  }
  loadProfilePage(call: Call, input: PublicInput<"loadProfilePage">) {
    return this.#service.loadProfilePage(call, input);
  }
  loadMatchPage(call: Call, input: PublicInput<"loadMatchPage">) {
    return this.#service.loadMatchPage(call, input);
  }
  requestPublicRefresh(call: Call, input: PublicInput<"requestPublicRefresh">) {
    return this.#service.requestPublicRefresh(call, input);
  }
  beginOptOut(call: Call, input: PublicInput<"beginOptOut">) {
    return this.#service.beginOptOut(call, input);
  }
  completeOptOut(call: Call, input: PublicInput<"completeOptOut">) {
    return this.#service.completeOptOut(call, input);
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

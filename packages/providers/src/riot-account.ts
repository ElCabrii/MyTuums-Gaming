import * as z from "zod";
import { stripNul } from "./http.js";

/** Each key holder gets other PUUIDs for the same players, but always of this length. */
export const PUUID = /^[A-Za-z0-9_-]{78}$/;

/** Riot leaves out a name that an account does not have; it is then "". */
const name = z.string().default("").transform(stripNul);

export const riotAccountSchema = z.object({
  puuid: z.string().regex(PUUID),
  gameName: name,
  tagLine: name,
});
export type RiotAccount = z.infer<typeof riotAccountSchema>;

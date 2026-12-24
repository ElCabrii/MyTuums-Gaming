import { expect, it } from "vitest";
import { publicationDecision, type PublicationInput } from "./publication.js";

const visible = { publicProfile: true, paused: false, optedOut: false };
type Profile = typeof visible | null;

const decide = (
  profile: Profile,
  environment: PublicationInput["environment"] = "production",
  scope: PublicationInput["scope"] = "opted-in",
) => publicationDecision({ environment, scope, page: { kind: "profile", profile } });

const NOT_FOUND = { status: 404, robots: "noindex, nofollow" };

it("publishes and indexes an opted-in profile in production only", () => {
  expect(decide(visible)).toEqual({ status: 200, robots: "index, follow", reason: "opted_in" });
  for (const environment of ["development", "test", "preview"] as const) {
    expect(decide(visible, environment)).toEqual({
      status: 200,
      robots: "noindex, nofollow",
      reason: "not_production",
    });
  }
});

it.each([
  ["unknown", null, "not_public"],
  ["not opted in", { ...visible, publicProfile: false }, "not_public"],
  ["paused", { ...visible, paused: true }, "paused"],
  ["opted out", { ...visible, optedOut: true }, "opted_out"],
  ["opted out and paused", { publicProfile: true, paused: true, optedOut: true }, "opted_out"],
])("answers the same 404 for a profile that is %s", (_case, profile, reason) => {
  for (const environment of ["production", "preview"] as const) {
    expect(decide(profile, environment)).toEqual({ ...NOT_FOUND, reason });
  }
});

it("serves only unindexed sample pages under the sample scope", () => {
  expect(decide(visible, "production", "sample")).toEqual({ ...NOT_FOUND, reason: "not_public" });
  for (const scope of ["sample", "opted-in"] as const) {
    expect(
      publicationDecision({ environment: "production", scope, page: { kind: "sample" } }),
    ).toEqual({ status: 200, robots: "noindex, nofollow", reason: "sample" });
  }
});

import type { RiotId } from "@mytuums-gaming/contract";

/** Each part is isolated, so that a name written from right to left leaves the tag at its place. */
export const RiotIdText = ({ gameName, tagLine }: RiotId) => (
  <>
    <bdi>{gameName}</bdi>{" "}
    <span class="text-muted-foreground font-normal">
      #<bdi>{tagLine}</bdi>
    </span>
  </>
);

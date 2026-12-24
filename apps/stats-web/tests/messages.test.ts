import { expect, it } from "vitest";
import en from "../messages/en.json";
import fr from "../messages/fr.json";

it("says the same things in both languages, with the same values filled in", () => {
  const values = (messages: typeof en | typeof fr) =>
    Object.fromEntries(
      Object.entries(messages).map(([key, text]) => [key, text.match(/\{\w+\}/g)?.sort()]),
    );
  expect(values(fr)).toEqual(values(en));
});

it("puts the French no-break space before a colon and the narrow one before ; ? and !", () => {
  const wrong = Object.entries(fr).filter(
    ([key, text]) => key !== "$schema" && /[^\u00a0]:|[^\u202f][;?!]/.test(text),
  );
  expect(wrong).toEqual([]);
});

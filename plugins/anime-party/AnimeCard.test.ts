import { describe, expect, it } from "vitest";
import { episodeLabel } from "./titles";

describe("episode labels", () => {
  const show = { title: "Bocchi the Rock!" };

  it("names a track by its show and episode number", () => {
    expect(episodeLabel(show, { number: 7 })).toBe(
      "Bocchi the Rock! · Episode 7"
    );
  });

  it("degrades to whichever half it has", () => {
    expect(episodeLabel(show, null)).toBe("Bocchi the Rock!");
    expect(episodeLabel(null, { number: 3 })).toBe("Episode 3");
    expect(episodeLabel(null, null)).toBe("");
  });

  it("keeps episode 0 (a special or a recap) a real episode", () => {
    expect(episodeLabel(show, { number: 0 })).toBe(
      "Bocchi the Rock! · Episode 0"
    );
  });
});

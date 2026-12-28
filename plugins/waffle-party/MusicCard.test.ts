import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import LoopButton, {
  loopLabelFor,
} from "./LoopButton.svelte";

describe("party control states", () => {
  it.each([
    ["off", "Loop Off"],
    ["track", "Loop Track"],
    ["queue", "Loop Queue"],
  ] as const)("labels %s loop mode", (mode, label) => {
    expect(loopLabelFor(mode)).toBe(label);
    const { body } = render(LoopButton, {
      props: { mode, onclick: () => {} },
    });
    expect(body).toContain(`aria-label="${label}"`);
    // The app's tooltip, not the browser's. This used to assert the native
    // `title` and so passed happily while the loop button was the last
    // control still popping an unstyled OS tooltip in the middle of the app.
    expect(body).not.toContain("title=");
  });

  it("lights the loop button only while it loops", () => {
    const html = (mode: "off" | "track") => render(LoopButton, { props: { mode, onclick: () => {} } }).body;
    expect(html("off")).not.toContain("bg-primary/10");
    expect(html("track")).toContain("bg-primary/10");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPARTURE_GRACE_MS, isAbandoned, isPartyOnScreen, unloadAction, watchParty, type Party } from "./party-watch";

function setup(self: string, members: string[], online: string[]) {
  const peers = new Set(online);
  const party: Party = { ownerDid: "host", closed: false, members: new Map(members.map((m) => [m, m])) };
  const send = vi.fn();
  const immediate = vi.fn();
  let drop: (peer: { did: string; name: string }) => void = () => {};
  let unload = () => {};
  const stop = watchParty({
    host: {
      peers: () => [...peers].map((did) => ({ did, name: did })),
      onPeerDisconnect: (l) => ((drop = l), () => {}),
      onBeforeDisconnect: (l) => ((unload = l), () => {}),
      sendUpdateImmediately: immediate,
    },
    cardId: "card",
    selfDid: () => self,
    party: () => party,
    send,
  });
  return {
    party, peers, send, immediate, stop,
    drop: (did: string) => { peers.delete(did); drop({ did, name: did }); },
    unload: () => unload(),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("watchParty", () => {
  it("closes the party when the host stays gone, not when they come back", () => {
    const t = setup("bo", ["host", "bo"], ["host"]);
    t.drop("host");
    vi.advanceTimersByTime(DEPARTURE_GRACE_MS - 1);
    t.peers.add("host");
    vi.advanceTimersByTime(30_000);
    expect(t.send).not.toHaveBeenCalled();
    t.drop("host");
    vi.advanceTimersByTime(DEPARTURE_GRACE_MS);
    expect(t.send).toHaveBeenCalledWith({ action: "host-left" });
    t.stop();
  });

  it("notices a host who was gone before it looked", () => {
    const t = setup("bo", ["host", "bo"], []);
    vi.advanceTimersByTime(5_000 + DEPARTURE_GRACE_MS);
    expect(t.send).toHaveBeenCalledWith({ action: "host-left" });
    t.stop();
  });

  it("blames its own connection when the other members are gone too", () => {
    const t = setup("bo", ["host", "bo", "cy"], []);
    vi.advanceTimersByTime(60_000);
    expect(t.send).not.toHaveBeenCalled();
    t.stop();
  });

  it("gives a member who dropped out the same time to come back", () => {
    const t = setup("host", ["host", "bo", "cy"], ["bo", "cy"]);
    t.drop("bo");
    t.drop("cy");
    vi.advanceTimersByTime(2_000);
    t.peers.add("cy");
    vi.advanceTimersByTime(DEPARTURE_GRACE_MS);
    expect(t.send.mock.calls).toEqual([[{ action: "prune", did: "bo" }]]);
    t.stop();
  });

  it("knows which parties are on screen, and stops with its surface", () => {
    const t = setup("bo", ["host", "bo"], []);
    expect(isPartyOnScreen("card")).toBe(true);
    t.stop();
    expect(isPartyOnScreen("card")).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("says a member left when the page goes, and nothing for the host", () => {
    const t = setup("bo", ["host", "bo"], ["host"]);
    t.unload();
    expect(t.immediate).toHaveBeenCalledWith("card", { action: "leave" });
    t.stop();
    const members = new Map([["host", ""], ["bo", ""]]);
    expect(unloadAction({ ownerDid: "host", closed: false, members }, "host")).toBeNull();
    expect(unloadAction({ ownerDid: "host", closed: false, members }, "bo")).toEqual({ action: "leave" });
  });

  it("calls a party abandoned only when it is its host's, off screen and empty", () => {
    const party: Party = { ownerDid: "host", closed: false, members: new Map([["host", ""], ["bo", ""]]) };
    const host = (self: string, ...dids: string[]) => ({
      selfDid: () => self,
      peers: () => dids.map((did) => ({ did, name: did })),
    });
    expect(isAbandoned("card", party, host("host", "cy"))).toBe(true);
    expect(isAbandoned("card", party, host("host", "bo"))).toBe(false);
    expect(isAbandoned("card", party, host("bo"))).toBe(false);
    const t = setup("host", ["host"], []);
    expect(isAbandoned("card", party, host("host"))).toBe(false);
    t.stop();
  });
});

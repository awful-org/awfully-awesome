import { describe, expect, it } from "vitest";
import {
  initialState,
  reduce,
  reelGames,
  sampleGames,
  sampleSpinPool,
  SPIN_POOL_CAP,
  spinPool,
  type RouletteState,
} from "./logic";

const ctx = (did: string, name = "N", id = "u1", lamport = 1) => ({
  senderDid: did, senderName: name, updateId: id, lamport, ephemeral: false,
});

function twoLibraries(): RouletteState {
  let s = initialState({});
  for (const [did, appids] of [["did:a", [10, 20, 30, 40]], ["did:b", [20, 30, 40, 50]]] as const) {
    s = reduce(
      s,
      { data: { action: "library", steamId: "76561198000000000", part: 1, of: 1, appids: [...appids] } },
      ctx(did, did, `lib-${did}`)
    ) as RouletteState;
  }
  return s; // common: 20, 30, 40
}

describe("spin pool (multiplayer filter)", () => {
  it("spins over the carried pool and records its size", () => {
    const s = twoLibraries();
    const spun = reduce(s, { data: { action: "spin", pool: [20, 40] } }, ctx("did:a", "A", "sp")) as RouletteState;
    expect(spun.spun).toBe(true);
    expect([20, 40]).toContain(spun.winnerAppid);
    expect(spun.potSize).toBe(2);
  });

  it("intersects a pool with the common games - unowned ids drop, spin lands", () => {
    // A concurrent library link can change `common` between the spinner's
    // snapshot and the fold; rejecting used to strand every client unspun.
    const s = twoLibraries();
    const spun = reduce(s, { data: { action: "spin", pool: [20, 99] } }, ctx("did:a", "A", "sp")) as RouletteState;
    expect(spun.spun).toBe(true);
    expect(spun.winnerAppid).toBe(20);
    expect(spun.potSize).toBe(1);
  });

  it("a pool with nothing in common falls back to the full common set", () => {
    const s = twoLibraries();
    const spun = reduce(s, { data: { action: "spin", pool: [98, 99] } }, ctx("did:a", "A", "sp")) as RouletteState;
    expect(spun.spun).toBe(true);
    expect([20, 30, 40]).toContain(spun.winnerAppid);
    expect(spun.potSize).toBe(3);
  });

  it("records the drawn pool for the roll animation", () => {
    const s = twoLibraries();
    const spun = reduce(s, { data: { action: "spin", pool: [20, 40] } }, ctx("did:a", "A", "sp")) as RouletteState;
    expect(spun.pool).toEqual([20, 40]);
  });

  it("respin resets the round but keeps the libraries", () => {
    const s = twoLibraries();
    const spun = reduce(s, { data: { action: "spin" } }, ctx("did:a", "A", "sp")) as RouletteState;
    const reset = reduce(spun, { data: { action: "respin" } }, ctx("did:b", "B", "rs", 2)) as RouletteState;
    expect(reset.spun).toBe(false);
    expect(reset.winnerAppid).toBeNull();
    expect(reset.pool).toEqual([]);
    expect(reset.libraries.size).toBe(2);
    // respin on an unspun card is a no-op
    expect(reduce(reset, { data: { action: "respin" } }, ctx("did:a", "A", "rs2", 3))).toBe(reset);
    // and the next spin lands again
    const again = reduce(reset, { data: { action: "spin" } }, ctx("did:a", "A", "sp2", 4)) as RouletteState;
    expect(again.spun).toBe(true);
  });

  it("no pool means the full common set, deterministic as before", () => {
    const s = twoLibraries();
    const a = reduce(s, { data: { action: "spin" } }, ctx("did:a", "A", "same")) as RouletteState;
    const b = reduce(s, { data: { action: "spin" } }, ctx("did:a", "A", "same")) as RouletteState;
    expect(a.winnerAppid).toBe(b.winnerAppid);
    expect(a.potSize).toBe(3);
  });
});

describe("sampleSpinPool", () => {
  it("passes small pools through untouched", () => {
    const small = [1, 2, 3];
    expect(sampleSpinPool(small)).toBe(small);
  });

  it("caps a big pool under the 4KB update budget, deterministically", () => {
    // ~590 shared appids already blew the cap in the wild; make it 3000.
    const big = Array.from({ length: 3000 }, (_, i) => (i + 1) * 137);
    const a = sampleSpinPool(big);
    expect(a).toEqual(sampleSpinPool(big));
    expect(a).toHaveLength(SPIN_POOL_CAP);
    expect(
      JSON.stringify({ action: "spin", pool: a }).length
    ).toBeLessThan(4096);
    // Every sampled id is a real pool member and order is preserved.
    const bigSet = new Set(big);
    expect(a.every((id) => bigSet.has(id))).toBe(true);
    expect([...a].sort((x, y) => x - y)).toEqual(a);
  });
});

describe("the reel", () => {
  const pool = [10, 20, 30, 40, 50, 60, 70];

  it("ends on the winner and never shows it earlier", () => {
    for (const winner of pool) {
      const reel = reelGames(pool, winner);
      expect(reel).toHaveLength(24);
      expect(reel.at(-1)).toBe(winner);
      expect(reel.slice(0, -1)).not.toContain(winner);
    }
  });

  it("is just the winner when it was the only game", () => {
    expect(reelGames([10], 10)).toEqual([10]);
  });

  it("spreads its picks over a big pool and repeats a small one", () => {
    const big = Array.from({ length: 90 }, (_, i) => i);
    expect(sampleGames(big, 9)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
    expect(sampleGames([1, 2], 4)).toEqual([1, 2, 1, 2]);
    expect(sampleGames([], 9)).toEqual([]);
  });
});

describe("what a spin draws from", () => {
  const flags = new Map([[1, true], [2, false]]);
  const known = (id: number) => flags.get(id);

  it("drops single-player games and keeps the ones nobody could look up", () => {
    expect(spinPool([1, 2, 3], true, known)).toEqual([1, 3]);
  });

  it("is every shared game with the filter off, or when it leaves none", () => {
    expect(spinPool([1, 2, 3], false, known)).toEqual([1, 2, 3]);
    expect(spinPool([2], true, known)).toEqual([2]);
  });
});

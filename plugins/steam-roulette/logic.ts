/**
 * Pure steam-roulette logic. Libraries arrive as CHUNKED updates (the update
 * payload cap is 4 KB and a Steam library is thousands of appids), keyed per
 * member; the roulette runs over the intersection of complete libraries.
 */
import type { UpdateCtx } from "$lib/plugins/api";

export interface MemberLibrary {
  name: string;
  steamId: string;
  /** Parts received so far, keyed by part index (1-based). */
  parts: Map<number, number[]>;
  totalParts: number;
}

export interface RouletteState {
  libraries: Map<string, MemberLibrary>; // senderDid -> library
  spun: boolean;
  winnerAppid: number | null;
  spinnerName: string;
  /** How many games were in the pool the winning spin drew from. */
  potSize: number;
  /** The exact pool the winning spin drew from - what the roll animation
   *  shows, so a multiplayer-only spin rolls over multiplayer games, not
   *  the full common set. */
  pool: number[];
}

export const initialState = (_cardData: unknown): RouletteState => ({
  libraries: new Map(),
  spun: false,
  winnerAppid: null,
  spinnerName: "",
  potSize: 0,
  pool: [],
});

export function isComplete(lib: MemberLibrary): boolean {
  if (lib.totalParts < 1 || lib.parts.size < lib.totalParts) return false;
  for (let i = 1; i <= lib.totalParts; i++) if (!lib.parts.has(i)) return false;
  return true;
}

export function appidsOf(lib: MemberLibrary): Set<number> {
  const out = new Set<number>();
  for (let i = 1; i <= lib.totalParts; i++) {
    for (const id of lib.parts.get(i) ?? []) out.add(id);
  }
  return out;
}

/** Appids owned by EVERY member with a complete library, sorted ascending -
 *  the sort is what makes the winner index deterministic on every client. */
export function commonGames(state: RouletteState): number[] {
  const complete = [...state.libraries.values()].filter(isComplete);
  if (complete.length < 2) return [];
  let common = appidsOf(complete[0]);
  for (const lib of complete.slice(1)) {
    const ids = appidsOf(lib);
    common = new Set([...common].filter((id) => ids.has(id)));
  }
  return [...common].sort((a, b) => a - b);
}

/**
 * A spin update must fit the host's 4KB cap; ~400 appids (up to 8 chars
 * each plus commas) leaves comfortable headroom. Even-spread sampling over
 * the sorted pool: deterministic for a given pool, unbiased across the
 * appid range (a plain slice would favor the oldest games).
 */
export const SPIN_POOL_CAP = 400;
export function sampleSpinPool(pool: number[], cap = SPIN_POOL_CAP): number[] {
  if (pool.length <= cap) return pool;
  const step = pool.length / cap;
  return Array.from({ length: cap }, (_, i) => pool[Math.floor(i * step)]);
}

export function hashSeed(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash = hash & hash;
  }
  return hash >>> 0;
}

const MAX_PARTS = 40; // 40 * ~350 appids = 14k games, beyond any real library

export const reduce = function (
  state: unknown,
  update: { data: unknown },
  ctx: UpdateCtx
) {
  const s = state as RouletteState;
  const data = update.data as Record<string, unknown>;

  if (data.action === "library") {
    if (s.spun) return state; // the roulette is decided, late links change nothing
    const part = data.part;
    const of = data.of;
    const appids = data.appids;
    if (
      typeof part !== "number" || !Number.isInteger(part) || part < 1 ||
      typeof of !== "number" || !Number.isInteger(of) || of < 1 || of > MAX_PARTS ||
      part > of || !Array.isArray(appids) ||
      typeof data.steamId !== "string"
    ) {
      return state;
    }
    const clean = appids.filter(
      (id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0
    );
    const libraries = new Map(s.libraries);
    const prev = libraries.get(ctx.senderDid);
    // A re-link (new steamId or new part count) starts the library over.
    const lib: MemberLibrary =
      prev && prev.steamId === data.steamId && prev.totalParts === of
        ? { ...prev, parts: new Map(prev.parts) }
        : { name: ctx.senderName, steamId: data.steamId, parts: new Map(), totalParts: of };
    lib.parts.set(part, clean);
    libraries.set(ctx.senderDid, lib);
    return { ...s, libraries };
  }

  if (data.action === "unlink") {
    if (s.spun) return state;
    if (!s.libraries.has(ctx.senderDid)) return state;
    const libraries = new Map(s.libraries);
    libraries.delete(ctx.senderDid);
    return { ...s, libraries };
  }

  if (data.action === "spin") {
    if (s.spun) return state; // first spin wins
    const common = commonGames(s);
    if (common.length === 0) return state;
    // The spin CARRIES its pool (e.g. the multiplayer-only subset).
    // Multiplayer flags come from per-app fetches that finish at different
    // times on different clients, so the pool cannot be derived locally -
    // it must ride the signed update to stay deterministic. It is
    // INTERSECTED with the common games, not required to equal them: a
    // library update can sort between the spinner's snapshot and the spin
    // (concurrent link, lamport race), and rejecting the whole spin for
    // that left every client stuck unspun. The intersection keeps the spin
    // landing while still refusing to smuggle in a game somebody does not
    // own; an empty intersection falls back to the full common set.
    let pool = common;
    if (Array.isArray(data.pool) && data.pool.length > 0) {
      const commonSet = new Set(common);
      const candidate = data.pool.filter(
        (id): id is number =>
          typeof id === "number" && Number.isInteger(id) && commonSet.has(id)
      );
      const cleaned = [...new Set(candidate)].sort((a, b) => a - b);
      if (cleaned.length > 0) pool = cleaned;
    }
    const winner = pool[hashSeed(ctx.updateId + ctx.senderDid) % pool.length];
    return {
      ...s,
      spun: true,
      winnerAppid: winner,
      spinnerName: ctx.senderName,
      potSize: pool.length,
      pool,
    };
  }

  if (data.action === "respin") {
    // Back to the pool view for another round; the linked libraries stay.
    // First-spin-wins still holds within a round because fold order is
    // global: a respin and a concurrent spin land the same way everywhere.
    if (!s.spun) return state;
    return {
      ...s,
      spun: false,
      winnerAppid: null,
      spinnerName: "",
      potSize: 0,
      pool: [],
    };
  }

  return state;
};

/** `count` games spread evenly over the pool, repeating a pool smaller than
 *  that: what the card shows before a spin. */
export function sampleGames(pool: readonly number[], count: number): number[] {
  const n = pool.length;
  if (n === 0) return [];
  return Array.from({ length: count }, (_, i) =>
    n >= count ? pool[Math.floor((i * n) / count)] : pool[i % n]
  );
}

/** What rolls past in a spin: games from the pool, then the winner, which
 *  shows up nowhere before the end so the reel never seems to pass it. */
export function reelGames(
  pool: readonly number[],
  winner: number,
  count = 24
): number[] {
  const others = pool.filter((id) => id !== winner);
  return [...sampleGames(others, count - 1), winner];
}

/**
 * What a spin draws from. Multiplayer only drops the games known NOT to be,
 * so a game nobody could look up stays in rather than silently vanishing;
 * with none left it is every shared game.
 */
export function spinPool(
  common: number[],
  multiplayerOnly: boolean,
  isMultiplayer: (appid: number) => boolean | undefined
): number[] {
  if (!multiplayerOnly) return common;
  const pool = common.filter((id) => isMultiplayer(id) !== false);
  return pool.length ? pool : common;
}

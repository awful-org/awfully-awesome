/**
 * What this device knows about Steam games, shared by every roulette card on
 * the page so two cards never look the same game up twice, and kept in plugin
 * storage so a reload does not either.
 */
import type { HostApi } from "$lib/plugins/api";
import { fetchGameInfo, INFO_BATCH, RateLimitedError, type GameInfo } from "./steam-api";

const KEY = "games";
/** The proxy counts requests in one-minute windows and does not say when the
 *  current one ends, so after a refusal wait out a whole one. */
const RATE_WINDOW_MS = 60_000;

export const games = $state<{
  info: Record<string, GameInfo>;
  /** A lookup is under way that the pot is worth waiting for. */
  busy: boolean;
}>({ info: {}, busy: false });

const wanted = new Set<number>();
let running = false;
/** Steam or the proxy said no: leave it until the page is next loaded. */
let gaveUp = false;
let restored: Promise<void> | null = null;

function restore(host: HostApi): Promise<void> {
  return (restored ??= host.storage
    .get(KEY)
    .then((saved) => {
      if (saved && typeof saved === "object")
        games.info = { ...(saved as Record<string, GameInfo>), ...games.info };
    })
    .catch(() => {
      // Unreadable storage only costs a lookup.
    }));
}

export async function wantGames(host: HostApi, appids: number[]): Promise<void> {
  await restore(host);
  for (const id of appids) if (!(String(id) in games.info)) wanted.add(id);
  if (running || gaveUp || !wanted.size) return;
  running = true;
  games.busy = true;
  while (wanted.size) {
    const batch = [...wanted].slice(0, INFO_BATCH);
    try {
      const found = await fetchGameInfo(batch);
      const next = { ...games.info };
      // A game Steam left out is settled too, or it would be asked for forever.
      for (const id of batch) {
        next[String(id)] = found.get(id) ?? { name: "", multiplayer: false };
        wanted.delete(id);
      }
      games.info = next;
      void host.storage.set(KEY, next).catch(() => {});
    } catch (err) {
      games.busy = false;
      if (!(err instanceof RateLimitedError)) {
        gaveUp = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, RATE_WINDOW_MS));
    }
  }
  games.busy = false;
  running = false;
}

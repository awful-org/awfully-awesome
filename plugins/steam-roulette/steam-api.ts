/**
 * Steam via the instance's generic /plugin-proxy: browsers cannot reach
 * Steam directly (no CORS), and the proxy substitutes {{secret:STEAM}}
 * server-side so the API key never ships to clients.
 *
 * Instance requirements (see the repo README):
 *   PLUGIN_PROXY_HOSTS=api.steampowered.com
 *   PLUGIN_PROXY_SECRETS=STEAM@api.steampowered.com?key=<your steam web api key>
 */
// Asked for per request, never hoisted into a module-level const.
//
// This used to be `import.meta.env.VITE_API_URL || "https://awful.frav.in"`,
// which vite replaced with the literal value at build time. Two things were
// wrong with that: the instance's own address ended up inside the bundle, so
// no two instances shipped the same JavaScript and a published build hash
// could not describe any of them; and on an instance that set nothing, every
// Steam lookup went to awful.frav.in - somebody else's relay, and their
// steam key - without either operator knowing. The host reads its api origin
// from /config.json after load, so there is nothing to inline any more.
import { proxyUrl } from "$lib/plugins/api";

const proxied = proxyUrl;

export interface OwnedGame {
  appid: number;
  name: string;
}

const idRe = /^[0-9]{17}$/;
const vanityRe = /^[A-Za-z0-9_-]{2,64}$/;

/** A pasted profile can be an id64, a vanity name, or a full profile url. */
export function parseProfileInput(q: string): { steamId?: string; vanity?: string } {
  q = q.trim();
  // People paste urls without the scheme ("steamcommunity.com/id/gaben");
  // new URL() refuses those, and the bare-string fallbacks cannot match a
  // path either - so the most natural paste of all failed.
  if (!/^https?:\/\//i.test(q) && q.includes("/")) {
    q = "https://" + q;
  }
  try {
    const u = new URL(q);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] === "profiles" && idRe.test(parts[1] ?? "")) return { steamId: parts[1] };
    if (parts[0] === "id" && vanityRe.test(parts[1] ?? "")) return { vanity: parts[1] };
    return {};
  } catch {
    if (idRe.test(q)) return { steamId: q };
    if (vanityRe.test(q)) return { vanity: q };
    return {};
  }
}

/** The relay's proxy takes 10 requests a minute from one address. */
export class RateLimitedError extends Error {
  constructor() {
    super("Too many Steam lookups. Try again in a minute.");
  }
}

async function proxyJson<T>(upstream: string): Promise<T> {
  const res = await fetch(proxied(upstream));
  if (res.status === 204) throw new Error("unconfigured");
  if (res.status === 429) throw new RateLimitedError();
  if (!res.ok) throw new Error("Steam lookup failed");
  return (await res.json()) as T;
}

export async function resolveSteamId(query: string): Promise<string> {
  const parsed = parseProfileInput(query);
  if (parsed.steamId) return parsed.steamId;
  if (!parsed.vanity) throw new Error("That does not look like a Steam profile");
  const data = await proxyJson<{ response?: { success?: number; steamid?: string } }>(
    "https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/?key={{secret:STEAM}}&vanityurl=" +
      encodeURIComponent(parsed.vanity)
  );
  if (data.response?.success !== 1 || !data.response.steamid) {
    throw new Error("Profile not found");
  }
  return data.response.steamid;
}

export async function fetchOwnedGames(steamId: string): Promise<OwnedGame[]> {
  const data = await proxyJson<{ response?: { games?: OwnedGame[] } }>(
    "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?include_appinfo=1&include_played_free_games=1&key={{secret:STEAM}}&steamid=" +
      encodeURIComponent(steamId)
  );
  const games = data.response?.games ?? [];
  if (games.length === 0) {
    throw new Error("Library is empty or private - set game details to public on Steam");
  }
  return games;
}

/** ~350 appids per update keeps each chunk safely under the 4 KB payload cap. */
export function chunkAppids(games: OwnedGame[], size = 350): number[][] {
  const ids = games.map((g) => g.appid);
  const out: number[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** Steam category ids that mean "playable together". */
const MP_CATEGORIES = new Set([1, 9, 20, 36, 38]); // multi, co-op, mmo, online pvp, online co-op

export interface GameInfo {
  name: string;
  multiplayer: boolean;
  /** The store header's path under ART_BASE; absent when Steam gave none. */
  art?: string;
}

const ART_BASE = "https://shared.cloudflare.steamstatic.com/store_item_assets/";

/** Header art, 460x215. The plain address works for most games, so it stands
 *  in for one that was never looked up. */
export function headerUrl(appid: number, info?: GameInfo): string {
  return info?.art
    ? ART_BASE + info.art
    : `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`;
}

interface StoreItem {
  id?: number;
  success?: number;
  name?: string;
  categories?: { supported_player_categoryids?: number[] };
  assets?: { asset_url_format?: string; header?: string };
}

/** Keeps the request, encoded twice on its way through the proxy, near 3 KB. */
export const INFO_BATCH = 75;

export function parseGameInfo(items: StoreItem[]): Map<number, GameInfo> {
  const out = new Map<number, GameInfo>();
  for (const item of items) {
    if (typeof item.id !== "number") continue;
    const { asset_url_format: format, header } = item.assets ?? {};
    out.set(item.id, {
      name: item.success === 1 ? (item.name ?? "") : "",
      multiplayer: (item.categories?.supported_player_categoryids ?? []).some((c) =>
        MP_CATEGORIES.has(c)
      ),
      ...(format && header ? { art: format.replace("${FILENAME}", header) } : {}),
    });
  }
  return out;
}

/**
 * Name, art and player categories for up to INFO_BATCH games in one request.
 * The store's own appdetails answers one game at a time, which the proxy's
 * limit turned into minutes for a shared library. Needs no key.
 */
export async function fetchGameInfo(appids: number[]): Promise<Map<number, GameInfo>> {
  const query = {
    ids: appids.map((appid) => ({ appid })),
    context: { language: "english", country_code: "US" },
    data_request: { include_assets: true },
  };
  const data = await proxyJson<{ response?: { store_items?: StoreItem[] } }>(
    "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=" +
      encodeURIComponent(JSON.stringify(query))
  );
  return parseGameInfo(data.response?.store_items ?? []);
}

import { proxyUrl } from "$lib/plugins/api";

/** The sites a link may come from, and the hosts each one is served from. */
const SITES = {
  myinstants: { name: "MyInstants", hosts: ["www.myinstants.com"] },
  tuna: { name: "Voicemod Tuna", hosts: ["tuna.voicemod.net", "content-storage.voicemod.net"] },
} as const;

const INSTANTS = `https://${SITES.myinstants.hosts[0]}`;
const [TUNA_HOST, TUNA_FILES_HOST] = SITES.tuna.hosts;
const INSTANT_SOUND = /^\/media\/sounds\/[^/?#\\]+\.mp3$/i;
/** /instant/<slug>/, with the site's language in front ("/pt/") or not. */
const INSTANT_PAGE = /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/instant\/([^/]+)(?:\/embed)?\/?$/i;
const TUNA_PAGE = /^\/sound\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/?$/i;

/** What a pasted link names: a sound's page, or its MP3 directly. */
export type SoundLink = { site: keyof typeof SITES } & ({ page: string; fallbackName: string } | { sound: string });

export const siteName = (link: SoundLink): string => SITES[link.site].name;

/** The link rebuilt on a host the relay is asked for, or null when it is not a sound on a known site. */
export function parseSoundLink(raw: string): SoundLink | null {
  let url: URL;
  try {
    const text = raw.trim().replace(/^<(.*)>$/, "$1");
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.hostname === TUNA_HOST) {
    const id = TUNA_PAGE.exec(url.pathname)?.[1];
    return id ? { site: "tuna", page: `https://${TUNA_HOST}/sound/${id.toLowerCase()}`, fallbackName: "" } : null;
  }
  if (url.hostname !== "www.myinstants.com" && url.hostname !== "myinstants.com") return null;
  if (INSTANT_SOUND.test(url.pathname)) return { site: "myinstants", sound: INSTANTS + url.pathname };
  const slug = INSTANT_PAGE.exec(url.pathname)?.[1];
  return slug
    ? { site: "myinstants", page: `${INSTANTS}/en/instant/${slug}/`, fallbackName: nameFromSlug(slug) }
    : null;
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (whole, dec, hex, name) => {
    if (name) return named[name.toLowerCase()] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** A readable name out of "vine-boom-sound-70972" or "vine-boom.mp3". */
function nameFromSlug(slug: string): string {
  let text = slug;
  try {
    text = decodeURIComponent(slug);
  } catch {
    // Not valid percent-encoding: shown as it is.
  }
  return text.replace(/\.mp3$/i, "").replace(/-\d+$/, "").replace(/[-_]+/g, " ").trim();
}

/** The names the library takes: 1 to 32 characters, counted as people see them. */
export function clipName(name: string): string {
  return [...name.replace(/\s+/g, " ").trim()].slice(0, 32).join("").trim() || "Sound";
}

/** The page's own sound and title. The page also lists other sounds, so only its own markers are read. */
function readInstantPage(html: string): { sound: string; name: string } | null {
  const found =
    /<meta[^>]+property="og:audio"[^>]+content="([^"]+)"/i.exec(html)?.[1] ??
    /id="instant-page-button-element"[^>]*data-url="([^"]+)"/i.exec(html)?.[1];
  if (!found) return null;
  let sound: URL;
  try {
    sound = new URL(decodeEntities(found), INSTANTS);
  } catch {
    return null;
  }
  if (sound.origin !== INSTANTS || !INSTANT_SOUND.test(sound.pathname)) return null;
  const title = /<h1[^>]*id="instant-page-title"[^>]*>([^<]*)</i.exec(html)?.[1] ?? "";
  return { sound: INSTANTS + sound.pathname, name: decodeEntities(title).trim() };
}

/** Tuna describes the page's sound to search engines, in JSON. The rest of the page lists others. */
function readTunaPage(html: string): { sound: string; name: string } | null {
  for (const [, json] of html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(json);
      const items: unknown[] = Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
      for (const item of items as { "@type"?: unknown; name?: unknown; contentUrl?: unknown }[]) {
        if (item?.["@type"] !== "AudioObject" || typeof item.contentUrl !== "string") continue;
        const sound = new URL(item.contentUrl);
        if (sound.origin !== `https://${TUNA_FILES_HOST}`) continue;
        return { sound: sound.href, name: typeof item.name === "string" ? item.name : "" };
      }
    } catch {
      // Not JSON, or no URL: the next block may do.
    }
  }
  return null;
}

/** The sound a page is about, with its title. */
export function readSoundPage(site: SoundLink["site"], html: string): { sound: string; name: string } | null {
  return site === "tuna" ? readTunaPage(html) : readInstantPage(html);
}

async function get(link: SoundLink, url: string, fetcher: typeof fetch): Promise<Response> {
  const { name, hosts } = SITES[link.site];
  let response: Response;
  try {
    response = await fetcher(proxyUrl(url));
  } catch {
    throw new Error("This instance's relay could not be reached");
  }
  // 204: no plugin hosts are set at all. 403: some are, not this one.
  if (response.status === 204 || response.status === 403) {
    throw new Error(
      `${name} links are not turned on here: the instance's operator has to add ${hosts.join(" and ")} to PLUGIN_PROXY_HOSTS. You can still add an MP3 with +`,
    );
  }
  if (response.status === 429) throw new Error("Too many downloads at once. Try again in a minute");
  if (!response.ok) throw new Error(`${name} did not give this sound. Check the link, or try again later`);
  return response;
}

/** The MP3 a link leads to, as the file somebody would have picked by hand. */
export async function downloadSound(link: SoundLink, fetcher: typeof fetch = fetch): Promise<{ file: File; name: string }> {
  let sound: string;
  let name: string;
  if ("sound" in link) {
    sound = link.sound;
    name = nameFromSlug(sound.slice(sound.lastIndexOf("/") + 1));
  } else {
    const page = readSoundPage(link.site, await (await get(link, link.page, fetcher)).text());
    if (!page) throw new Error(`No sound was found on that ${siteName(link)} page`);
    sound = page.sound;
    name = page.name || link.fallbackName;
  }
  name = clipName(name);
  const bytes = await (await get(link, sound, fetcher)).arrayBuffer();
  return { file: new File([bytes], `${name}.mp3`, { type: "audio/mpeg" }), name };
}

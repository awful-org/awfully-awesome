import { describe, expect, it, vi } from "vitest";
import { clipName, downloadSound, parseSoundLink, readSoundPage } from "./links";

const PAGE = `<meta property="og:title" content="Pupue - Sound Button"/>
<meta property="og:audio" content="https://www.myinstants.com/media/sounds/pupue.mp3" />
<h1 id="instant-page-title">Pupue &amp; friends&#39;</h1>
<button id="instant-page-button-element" data-url="/media/sounds/pupue.mp3"></button>
<button onclick="play('/media/sounds/another.mp3')"></button>`;

describe("MyInstants links", () => {
  it.each([
    "https://www.myinstants.com/pt/instant/pupue-45121/",
    "https://www.myinstants.com/instant/pupue-45121",
    "http://myinstants.com/en/instant/pupue-45121/?utm_source=x#y",
    "www.myinstants.com/pt/instant/pupue-45121/",
    "https://www.myinstants.com/instant/pupue-45121/embed/",
    " <https://www.myinstants.com/pt/instant/pupue-45121/> ",
  ])("reads %s", (link) => {
    expect(parseSoundLink(link)).toEqual({
      site: "myinstants",
      page: "https://www.myinstants.com/en/instant/pupue-45121/",
      fallbackName: "pupue",
    });
  });

  it("reads a link to the MP3 itself", () => {
    expect(parseSoundLink("https://www.myinstants.com/media/sounds/pupue.mp3"))
      .toEqual({ site: "myinstants", sound: "https://www.myinstants.com/media/sounds/pupue.mp3" });
  });

  it.each([
    "",
    "vine boom",
    "https://example.com/instant/pupue-45121/",
    "https://www.myinstants.com.evil.test/instant/a/",
    "https://www.myinstants.com/pt/categories/memes/",
    "https://www.myinstants.com/media/sounds/../../x.mp3",
    "javascript:alert(1)",
  ])("refuses %j", (link) => {
    expect(parseSoundLink(link)).toBeNull();
  });
});

describe("MyInstants pages", () => {
  it("takes the page's own sound and its title", () => {
    expect(readSoundPage("myinstants", PAGE)).toEqual({
      sound: "https://www.myinstants.com/media/sounds/pupue.mp3",
      name: "Pupue & friends'",
    });
  });

  it("falls back to the big button", () => {
    expect(readSoundPage("myinstants", PAGE.replace(/<meta[^>]*>/g, ""))?.sound)
      .toBe("https://www.myinstants.com/media/sounds/pupue.mp3");
  });

  it("refuses a page without one, or that names another host", () => {
    expect(readSoundPage("myinstants", "<h1>Not found</h1>")).toBeNull();
    expect(readSoundPage("myinstants", `<meta property="og:audio" content="https://evil.test/media/sounds/a.mp3">`)).toBeNull();
  });

  it("cuts a name to what the library takes", () => {
    expect(clipName("  a \n b ")).toBe("a b");
    expect([...clipName("😀".repeat(40))]).toHaveLength(32);
    expect(clipName("")).toBe("Sound");
  });
});

describe("MyInstants downloads", () => {
  const link = parseSoundLink("https://www.myinstants.com/pt/instant/pupue-45121/")!;
  const upstream = (request: unknown) => new URL(String(request), "https://relay.test").searchParams.get("url");

  it("fetches the page, then its MP3, through the relay", async () => {
    const asked: (string | null)[] = [];
    const fetcher = vi.fn(async (request: unknown) => {
      expect(String(request)).toContain("/plugin-proxy?url=");
      asked.push(upstream(request));
      return asked.length === 1 ? new Response(PAGE) : new Response(new Uint8Array([0x49, 0x44, 0x33]));
    });
    const { file, name } = await downloadSound(link, fetcher as unknown as typeof fetch);
    expect(asked).toEqual([
      "https://www.myinstants.com/en/instant/pupue-45121/",
      "https://www.myinstants.com/media/sounds/pupue.mp3",
    ]);
    expect(name).toBe("Pupue & friends'");
    expect(file.name).toBe("Pupue & friends'.mp3");
    expect(file.size).toBe(3);
  });

  it("names a direct MP3 after its file", async () => {
    const direct = parseSoundLink("https://www.myinstants.com/media/sounds/vine-boom.mp3")!;
    const { name } = await downloadSound(direct, (async () => new Response("ID3")) as unknown as typeof fetch);
    expect(name).toBe("vine boom");
  });

  it.each([
    [204, "add www.myinstants.com to PLUGIN_PROXY_HOSTS"],
    [403, "PLUGIN_PROXY_HOSTS"],
    [429, "in a minute"],
    [502, "Check the link"],
  ])("says what a %i means", async (status, message) => {
    const fetcher = (async () => new Response(null, { status })) as unknown as typeof fetch;
    await expect(downloadSound(link, fetcher)).rejects.toThrow(message);
  });
});

describe("Voicemod Tuna", () => {
  const ID = "00a9071e-8ed6-4f29-af49-c9005466f41d";
  const FILE = "https://content-storage.voicemod.net/34a20ea0";
  const page = (contentUrl = FILE) => `<a href="https://us-tuna-sounds-files.voicemod.net/other.mp3"></a>
<script type="application/ld+json">not json</script>
<script type="application/ld+json">${JSON.stringify({
    "@graph": [
      { "@type": "ImageObject", contentUrl: "https://content-storage.voicemod.net/picture" },
      { "@type": "AudioObject", name: "King \"Angry\" Emote", contentUrl },
    ],
  })}</script>`;

  it("reads a sound's link and nothing else on the site", () => {
    expect(parseSoundLink(`https://tuna.voicemod.net/sound/${ID}?ref=x`))
      .toEqual({ site: "tuna", page: `https://tuna.voicemod.net/sound/${ID}`, fallbackName: "" });
    expect(parseSoundLink("https://tuna.voicemod.net/sounds/tag/games/")).toBeNull();
    expect(parseSoundLink("https://tuna.voicemod.net/sound/../secret")).toBeNull();
    expect(parseSoundLink(`https://tuna.voicemod.net.evil.test/sound/${ID}`)).toBeNull();
  });

  it("takes the sound the page describes, not the ones it lists", () => {
    expect(readSoundPage("tuna", page())).toEqual({ sound: FILE, name: 'King "Angry" Emote' });
    expect(readSoundPage("tuna", page("https://evil.test/a"))).toBeNull();
    expect(readSoundPage("tuna", "<h1>Gone</h1>")).toBeNull();
  });

  it("downloads it as an MP3 under its title", async () => {
    let calls = 0;
    const fetcher = (async () => new Response(calls++ ? "ID3" : page())) as unknown as typeof fetch;
    const { file, name } = await downloadSound(parseSoundLink(`https://tuna.voicemod.net/sound/${ID}`)!, fetcher);
    expect(name).toBe('King "Angry" Emote');
    expect(file.name.endsWith(".mp3")).toBe(true);
    expect(calls).toBe(2);
  });

  it("names both hosts when they are not allowed", async () => {
    const fetcher = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
    await expect(downloadSound(parseSoundLink(`https://tuna.voicemod.net/sound/${ID}`)!, fetcher))
      .rejects.toThrow("tuna.voicemod.net and content-storage.voicemod.net");
  });
});

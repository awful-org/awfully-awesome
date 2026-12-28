import { describe, expect, it } from "vitest";
import { headerUrl, parseGameInfo } from "./steam-api";

// Cut down from a real IStoreBrowseService/GetItems answer.
const items = [
  {
    id: 620,
    success: 1,
    name: "Portal 2",
    categories: { supported_player_categoryids: [2, 1, 9, 38] },
    assets: {
      asset_url_format: "steam/apps/620/${FILENAME}?t=1790187113",
      header: "faffc0f5/header.jpg",
    },
  },
  {
    id: 367520,
    success: 1,
    name: "Hollow Knight",
    categories: { supported_player_categoryids: [2] },
  },
  { id: 99999999, success: 15 },
];

describe("game info", () => {
  const info = parseGameInfo(items);

  it("reads the name, whether it is multiplayer, and the art", () => {
    expect(info.get(620)).toEqual({
      name: "Portal 2",
      multiplayer: true,
      art: "steam/apps/620/faffc0f5/header.jpg?t=1790187113",
    });
    expect(info.get(367520)?.multiplayer).toBe(false);
  });

  it("settles a game Steam does not know", () => {
    expect(info.get(99999999)).toEqual({ name: "", multiplayer: false });
  });

  it("falls back to the plain art address", () => {
    expect(headerUrl(620, info.get(620))).toBe(
      "https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/620/faffc0f5/header.jpg?t=1790187113"
    );
    expect(headerUrl(7)).toBe("https://cdn.cloudflare.steamstatic.com/steam/apps/7/header.jpg");
  });
});

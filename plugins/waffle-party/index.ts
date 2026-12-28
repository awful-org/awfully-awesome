import { definePlugin, type HostApi } from "$lib/plugins/api";
import { manifest } from "./manifest";
import MusicCard from "./MusicCard.svelte";
import WaffleCallTile from "./WaffleCallTile.svelte";
import WaffleWidget from "./WaffleWidget.svelte";
import {
  initialState,
  partyWatchedBy,
  playlistIdFromUrl,
  reduce,
  videoIdFromUrl,
  type MusicState,
} from "./logic";
import { isAbandoned, isPartyOnScreen } from "./party-watch";

export default definePlugin({
  manifest,
  card: MusicCard,
  widget: WaffleWidget,
  // In a call the party is a stream tile, not a chat card: the plugin shows
  // up in the grid like a screen share, everyone renders YouTube locally,
  // and only queue/playback state syncs. PURE predicate: every client
  // shows/hides the tile on the same folded state.
  callTile: WaffleCallTile,
  // The pinned strip follows the newest party YOU are in, across rooms.
  // (Pins are one-per-plugin by construction; the old singletonWidget flag
  // is deprecated and gone.)
  widgetMine: (cardState: unknown, selfDid: string) => {
    const s = cardState as MusicState | undefined;
    return !!s && !s.closed && s.members.has(selfDid);
  },
  // Only while someone in the party is in the call: a party its members have
  // all left used to keep its tile for good. Hosts from before `people`
  // decide on the state alone.
  callTileActive: (cardState: unknown, people?: { inCall: ReadonlySet<string>; joined: boolean }) => {
    const s = cardState as MusicState | undefined;
    if (!s || s.closed || !s.queue.length) return false;
    return !people || people.joined || [...s.members.keys()].some((did) => people.inCall.has(did));
  },
  onCallJoin: ({ cardId, cardState, host }: { cardId: string; cardState: unknown; host: HostApi }) => {
    const s = cardState as MusicState | undefined;
    if (s && isAbandoned(cardId, s, host))
      host.sendUpdate(cardId, { action: "close" }).catch(() => {});
  },
  callTileMenu: ({ card, cardState, host }) => {
    const s = cardState as MusicState | undefined;
    if (!s || s.closed || s.ownerDid !== host.selfDid()) return [];
    return [
      {
        id: "disband",
        label: "Disband party",
        icon: "lucide:circle-off",
        danger: true,
        run: () => host.sendUpdate(card.id, { action: "close" }),
      },
    ];
  },
  // The host renders these in the transmissions-style audience chip.
  callTileViewers: (cardState: unknown) => {
    const s = cardState as MusicState | undefined;
    return s ? [...s.members.values()] : [];
  },
  initialState,
  reduce,
  commands: {
    play: async (args: string, host: HostApi) => {
      const playlistId = playlistIdFromUrl(args.trim());
      const videoId = playlistId ? null : videoIdFromUrl(args.trim());
      if (!videoId && !playlistId) {
        // Thrown, so the host says it to the person who typed it and keeps
        // their draft; a warning in the console reached nobody.
        throw new Error(
          args.trim()
            ? "That isn't a YouTube video or playlist link. Paste one: /play https://youtu.be/..."
            : "Paste a YouTube video or playlist link: /play https://youtu.be/..."
        );
      }
      const cards = await host.cards();
      // Watching a party already: the link joins its queue, like adding it
      // from the queue panel, rather than closing the party for everyone to
      // start another. Anyone not in a party starts one as before.
      const self = host.selfDid();
      const online = new Set(host.peers().map((peer) => peer.did));
      const watching = partyWatchedBy(cards, self, (id, party) =>
        isPartyOnScreen(id) || [...party.members.keys()].some((did) => online.has(did))
      );
      if (watching) {
        await host.sendUpdate(
          watching,
          playlistId ? { action: "add-playlist", playlistId } : { action: "add", videoId }
        );
        return;
      }
      await Promise.all(
        cards
          .filter((card) => card.senderDid === host.selfDid())
          .map((card) => host.sendUpdate(card.id, { action: "close" }))
      );
      await host.sendCard({ videoId, playlistId, ownerDid: host.selfDid() });
    },
  },
});

<script lang="ts">
  import { onMount, untrack } from "svelte";
  import {
    CircleOff,
    List,
    ListPlus,
    LoaderCircle,
    LogIn,
    LogOut,
    Trash2,
  } from "@lucide/svelte";
  import type { HostApi } from "$lib/plugins/api";
  import type { Message } from "$lib/transport/transport.svelte";
  import type { Correction } from "$lib/plugins/watch";
  import { Tip } from "$lib/plugins/ui";
  import AnimePlayer from "./AnimePlayer.svelte";
  import AnimeSyncedControls from "./AnimeSyncedControls.svelte";
  import {
    episodes as fetchEpisodes,
    search as searchShows,
    UpstreamDownError,
    type Episode,
    type Lang,
    type Show,
  } from "./anilist";
  import {
    ADD_BATCH,
    QUEUE_CAP,
    initialState,
    seekTarget,
    stateTick,
    syncResponder,
    syncResponderFor,
    type AnimeState,
  } from "./logic";
  import { episodeLabel } from "./titles";
  import { driftCorrection, projectedTickPosition } from "./watch-drift";
  import { clockEstimateFor, ensureClock } from "./clock";
  import {
    tilePresence,
    registerPositionSource,
    livePosition,
    liveDurationState,
    parkHandoff,
    handoffIsReadyToRelease,
    takeParkedRendererControl,
    rendererSyncUpdate,
    type RendererHandoff,
  } from "./tile-presence.svelte";
  import { watchParty } from "./party-watch";

  /** AniList is down or rate-limiting this browser: a fact about the
   *  catalog, not about the party, so say when to try again. */
  const upstreamDown = (err: UpstreamDownError): string =>
    err.status === 429
      ? "AniList is limiting how often this browser can ask. Try again in a minute."
      : `AniList is not answering right now${err.status ? ` (it said ${err.status})` : ""}. Nothing here is broken; try again in a few minutes.`;

let cardsSnapshot:
  | Promise<Array<{ id: string; senderDid: string; state?: unknown }>>
  | null = null;
let cardsSnapshotValue: Array<{
  id: string;
  senderDid: string;
  state?: unknown;
}> = [];
let cardsSnapshotAt = 0;

function sharedCardsSnapshot(host: HostApi, force = false) {
  if (!force && Date.now() - cardsSnapshotAt < 1_000)
    return Promise.resolve(cardsSnapshotValue);
  if (cardsSnapshot) return cardsSnapshot;
  cardsSnapshot = host.cards().then((cards) => {
    cardsSnapshotValue = cards;
    cardsSnapshotAt = Date.now();
    return cards;
  }).finally(() => {
    cardsSnapshot = null;
  });
  return cardsSnapshot;
}

  interface Props {
    card: Message;
    cardState: unknown;
    host: HostApi;
  }
  let { card, cardState, host }: Props = $props();
  // cardState can transiently be undefined (a mid-build state read); an
  // empty party renders inert instead of throwing on every field access.
  const anime = $derived(
    (cardState as AnimeState | undefined) ?? initialState(null)
  );
  /** The list open under the controls. */
  let panel = $state<"queue" | "add" | null>(null);
  let queueList = $state<HTMLElement | null>(null);
  let error = $state("");
  let player = $state<AnimePlayer | null>(null);
  let playerHover = $state(false);
  // Sub or dub: this DEVICE's preference, read from plugin storage and
  // never sent to the room. Two members can watch the same second of the
  // same episode in different audio languages.
  let lang = $state<Lang>("jpn");
  // Search / pick-a-show, all local: the results that everyone sees travel
  // as one "search" update, not as a fetch per member.
  let query = $state("");
  let searching = $state(false);
  let changingShow = $state(false);
  // The show's episode list, fetched directly (open CORS) by each joined
  // member, and never synced: only the chosen episodes are.
  let episodeList = $state<Episode[]>([]);
  let episodesLoading = $state(false);
  let episodesError = $state("");
  let episodesLoadedFor: number | null = null;
  // Seeded from the shared position, then owned locally (the scrubber and
  // the renderer handoff both write it), so this must NOT track anime.
  let localPosition = $state(untrack(() => anime.position));
  let transition = $state<RendererHandoff | null>(null);
  let transitionNow = $state(Date.now());
  let activeResyncId = $state<string | null>(null);
  let duration = $state(0);
  let syncedJoinCount = 0;
  let syncedRequestId = "";
  let pending = $state<string | null>(null);
  let playerLoading = $state(true);
  /** The player wants a click inside the video; our controls step aside. */
  let playerNeedsClick = $state(false);
  // Re-read on reconnect below, so it stays $state - it just must not
  // capture host reactively here.
  let selfDid = $state(untrack(() => host.selfDid()));
  let lastDriftSeekAt = 0;
  // Fresh clock offset to the current tick's author, for projection.
  $effect(() => {
    if (anime.tickBy && anime.tickBy !== selfDid) ensureClock(host, anime.tickBy);
  });
  // Recomputed ONLY when the tick itself changes, never on unrelated state
  // folds: anime is a fresh object per fold, and a $derived reading
  // Date.now() would mint a new projected value on every join or activity
  // line - each one a changed position prop, each one a player seek.
  // svelte-ignore state_referenced_locally -- seeded once; the effect below
  // takes over. Seeding matters: effects run after mount, and the player is
  // constructed with this prop's mount-time value.
  let syncPosition = $state(untrack(() => anime.position));
  let lastTickKey = "";
  $effect(() => {
    const key = `${anime.tickAtMs}|${anime.tickBy}|${anime.position}|${anime.playing}|${anime.currentIndex}`;
    if (key === lastTickKey) return;
    lastTickKey = key;
    syncPosition =
      projectedTickPosition(
        stateTick(anime),
        clockEstimateFor(anime.tickBy),
        anime.tickBy === selfDid,
        Date.now()
      ) ?? anime.position;
  });
  let departureSent = false;
  let canRecreate = $state(false);
  let refreshInFlight = false;
  let refreshQueued = false;
  let wasClosed = false;
  let hasRefreshed = false;
  const refreshRecreate = () => {
    if (!anime.closed) {
      canRecreate = false;
      return;
    }
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    const force = !hasRefreshed || !wasClosed;
    hasRefreshed = true;
    wasClosed = true;
    void sharedCardsSnapshot(host, force)
      .then((cards) => {
        const mine = cards.filter((item) => item.senderDid === selfDid);
        const hasActiveParty = cards.some((item) => {
          const state = item.state as AnimeState | undefined;
          return (
            item.id !== card.id &&
            !!state &&
            !state.closed &&
            state.members.has(selfDid)
          );
        });
        canRecreate =
          anime.closed &&
          anime.queue.length > 0 &&
          mine.at(-1)?.id === card.id &&
          !hasActiveParty;
      })
      .finally(() => {
        refreshInFlight = false;
        if (refreshQueued) {
          refreshQueued = false;
          refreshRecreate();
        }
      });
  };
  const current = $derived(
    anime.currentIndex === null ? null : anime.queue[anime.currentIndex]
  );
  /** The renderer-handoff key for the playing episode. */
  const currentKey = $derived(current ? String(current.number) : null);
  const currentLabel = $derived(episodeLabel(anime.show, current));
  const transitionPosition = $derived.by(() => {
    if (!transition) return localPosition;
    const elapsed = transition.playing
      ? Math.max(0, transitionNow - transition.at) / 1_000
      : 0;
    return Math.min(
      transition.duration || Number.POSITIVE_INFINITY,
      transition.position + elapsed
    );
  });
  const rendererPosition = $derived.by(() => {
    return tilePresence.count > 0
      ? livePosition(anime.position)
      : transition
        ? transitionPosition
        : localPosition;
  });
  const rendererDuration = $derived(
    tilePresence.count > 0
      ? liveDurationState.duration
      : transition?.duration || duration
  );
  const joined = $derived(anime.members.has(selfDid));
  const picking = $derived(anime.show === null || changingShow);
  /** With nothing queued, choosing episodes is the only thing left to do. */
  const addOpen = $derived(panel === "add" || !anime.queue.length);
  const latest = $derived(anime.activity.at(-1));
  /** The card's small buttons, one size and shape. */
  const tool =
    "flex h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center rounded-md px-2 transition-colors disabled:opacity-60";
  const toolOff = "text-muted-foreground hover:bg-muted hover:text-foreground";
  const toolOn = "bg-primary/10 text-primary hover:bg-primary/20";
  // Bring the playing episode into view in the list, never the page.
  $effect(() => {
    anime.currentIndex;
    const row = queueList?.querySelector<HTMLElement>("[data-current]");
    if (queueList && row)
      queueList.scrollTop =
        row.offsetTop - queueList.offsetTop - queueList.clientHeight / 2 + row.offsetHeight / 2;
  });
  const listeners = $derived(
    Array.from(anime.members.entries()).map(([did, name]) => ({
      did,
      name: did === anime.ownerDid ? card.senderName : name,
    }))
  );
  /** Which episodes are already in the room's queue, for the add panel. */
  const queuedNumbers = $derived(new Set(anime.queue.map((ep) => ep.number)));
  const unqueued = $derived(
    episodeList.filter((ep) => !queuedNumbers.has(ep.number))
  );
  /** On the latest episode the show's list currently knows about. Open-ended
   *  on purpose: the show may still be airing, so this is not "the show
   *  ended", only "nothing newer is fetched yet". */
  const atLatest = $derived(
    current != null &&
      episodeList.length > 0 &&
      current.number >= Math.max(...episodeList.map((e) => e.number))
  );

  $effect(() => {
    if (!transition?.playing) return;
    const timer = window.setInterval(() => (transitionNow = Date.now()), 250);
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    const response = anime.syncResponse;
    if (
      !response ||
      response.targetDid !== selfDid ||
      response.id !== activeResyncId
    )
      return;
    activeResyncId = null;
    transition = {
      token: transition?.token ?? 0,
      position: anime.position,
      duration: response.duration || transition?.duration || duration,
      playing: anime.playing,
      at: Date.now(),
    };
    transitionNow = Date.now();
  });

  async function send(data: unknown, label?: string) {
    if (label) pending = label;
    try {
      await host.sendUpdate(card.id, data);
    } finally {
      if (label && pending === label) pending = null;
    }
  }
  // While THIS card renders the player, it is the live position source for
  // playerless surfaces (the sidebar widget).
  $effect(() => {
    if (tilePresence.count > 0 || !joined) return;
    const unregister = registerPositionSource(
      () => player?.currentTime() ?? localPosition
    );
    return () => {
      if (currentKey)
        parkHandoff(
          currentKey,
          player?.currentTime() ?? localPosition,
          duration,
          anime.playing
        );
      unregister();
    };
  });

  // Becoming the renderer after the call tile (leaving a call): the synced
  // state.position is stale by however long the tile played, so the tile
  // parked its live position - re-sync the party to it. Everyone else's
  // player is already ~there, so the seek is imperceptible to them and
  // saves US from restarting at the stale point.
  let tileWasRendering = false;
  $effect(() => {
    if (tilePresence.count > 0) {
      tileWasRendering = true;
      return;
    }
    if (!joined || !currentKey || anime.closed) return;
    const requestId = selfDid === anime.ownerDid ? "" : crypto.randomUUID();
    const takeover = takeParkedRendererControl(
      currentKey,
      selfDid,
      anime.ownerDid,
      requestId
    );
    if (takeover) {
      tileWasRendering = false;
      const h = takeover.handoff;
      // This is a fresh media element even when the episode did not change.
      // Do not let the previous player's ready state release the handoff.
      playerLoading = true;
      transition = h;
      transitionNow = Date.now();
      localPosition = h.position;
      // Suppress the join-sync effect that fires next: the handoff already
      // covers the auto-join activity the tile just created.
      syncedJoinCount = anime.activitySeq;
      if (takeover.update.action === "resync") activeResyncId = requestId;
      void send(takeover.update);
    } else if (tileWasRendering) {
      // The tile stood down but nothing was parked - a teardown-order race
      // (the player unmounting before the cleanup read it), an expired
      // handoff, anything. Its last PUBLISHED position is still the best
      // truth held anywhere; without this the fresh card player fell back
      // to the stale synced position, usually second 0 of the episode.
      tileWasRendering = false;
      const live = livePosition(anime.position);
      if (live > anime.position + 3) {
        playerLoading = true;
        transition = {
          token: 0,
          position: live,
          duration: liveDurationState.duration || duration || 0,
          playing: anime.playing,
          at: Date.now(),
        };
        transitionNow = Date.now();
        localPosition = live;
        syncedJoinCount = anime.activitySeq;
        const update = rendererSyncUpdate(
          selfDid,
          anime.ownerDid,
          live,
          requestId
        );
        if (update.action === "resync") activeResyncId = requestId;
        void send(update);
      }
    }
  });

  // ...and the lock-screen owner, with SYNCED handlers - same rule as the
  // call tile, whichever surface renders holds the OS media surface.
  $effect(() => {
    if (tilePresence.count > 0 || !joined || !currentKey || anime.closed) {
      host.setNowPlaying(null);
      return;
    }
    host.setNowPlaying({
      title: currentLabel,
      artist: anime.show?.title ?? "Anime Party",
      artworkUrl: anime.show?.image ?? undefined,
      playing: anime.playing,
      onPlay: () => void togglePlayback(),
      onPause: () => void togglePlayback(),
      onNext: () => void goNext(),
      onPrevious: () => void previous(),
    });
    return () => host.setNowPlaying(null);
  });

  function departureAction(): { action: "close" | "leave" } | null {
    // The call tile is rendering the party: this card unmounting (scrolled
    // away, view switched) is NOT the user leaving. Closing here is what
    // froze the party the moment the owner joined a call.
    if (tilePresence.count > 0) return null;
    if (departureSent || anime.closed || !joined) return null;
    departureSent = true;
    // Other members observe the host disconnect and apply the shared
    // reconnect grace; sending close here would bypass that protection.
    return selfDid === anime.ownerDid ? null : { action: "leave" };
  }
  async function togglePlayback() {
    const position =
      player?.currentTime() ??
      (tilePresence.count > 0 ? livePosition(anime.position) : rendererPosition);
    await send(
      { action: anime.playing ? "pause" : "play", position, atMs: Date.now() },
      anime.playing ? "Pausing…" : "Starting…"
    );
  }
  /** The next episode in the SHOW's full list - the smallest number
   *  strictly above the one playing - or null when we are already on the
   *  latest fetched episode. Next walks the show, not just the queue. */
  function nextEpisode(): Episode | null {
    if (!current) return null;
    let best: Episode | null = null;
    for (const ep of episodeList) {
      if (ep.number > current.number && (best === null || ep.number < best.number))
        best = ep;
    }
    return best;
  }
  /** The previous episode in the show's full list - the largest number
   *  strictly below the one playing - or null. */
  function prevEpisode(): Episode | null {
    if (!current) return null;
    let best: Episode | null = null;
    for (const ep of episodeList) {
      if (ep.number < current.number && (best === null || ep.number > best.number))
        best = ep;
    }
    return best;
  }
  async function goNext() {
    const n = nextEpisode();
    // No next episode: the "latest episode" note is already on screen, so the
    // press is a deliberate no-op rather than a stale skip action.
    if (n)
      await send(
        { action: "step", episode: { number: n.number }, at: "end" },
        "Next episode…"
      );
  }
  async function previous() {
    const p = prevEpisode();
    if (p)
      await send(
        { action: "step", episode: { number: p.number }, at: "start" },
        "Previous episode…"
      );
  }
  async function seekBy(delta: number) {
    const at = player?.currentTime() ?? rendererPosition;
    await send({
      action: "seek",
      position: seekTarget(at, delta, rendererDuration),
      atMs: Date.now(),
    });
  }
  async function seekTo(position: number) {
    transition = null;
    await send({ action: "seek", position, atMs: Date.now() });
  }
  async function ended() {
    if (anime.currentIndex === null) return;
    const n = nextEpisode();
    if (n) {
      await send({ action: "step", episode: { number: n.number }, at: "end" });
    } else {
      // The last episode finished: stop the party where it ended instead of
      // trying to keep a finished video "playing". Pause needs a finite
      // position >= 0.
      const at = player?.currentTime() ?? duration;
      await send({
        action: "pause",
        position: Number.isFinite(at) && at >= 0 ? at : 0,
        atMs: Date.now(),
      });
    }
  }
  async function join() {
    pending = "Joining party…";
    try {
      // Publish membership first. Scanning and hydrating every plugin card can
      // be slow while the relay is recovering, and must not delay this party's
      // join handshake.
      await host.sendUpdate(card.id, { action: "join" });
      const cards = await host.cards();
      await Promise.all(
        cards
          .filter((item) => {
            const state = item.state as AnimeState | undefined;
            return (
              item.id !== card.id &&
              !!state &&
              !state.closed &&
              state.members.has(selfDid)
            );
          })
          .map((item) => host.sendUpdate(item.id, { action: "leave" }))
      );
    } catch (err) {
      console.warn("[anime-party] joined party; old-party cleanup failed:", err);
    } finally {
      pending = null;
    }
  }
  async function toggleLang() {
    lang = lang === "jpn" ? "eng" : "jpn";
    try {
      await host.storage.set("lang", lang);
    } catch {
      // The choice just does not survive a reload.
    }
  }
  async function recreate() {
    if (!canRecreate || !anime.show || !anime.queue.length) return;
    // A card payload carries the show, not the queue (initialState reads no
    // episodes on purpose - a queue arrives through updates, where the
    // reducer bounds it). So re-add it the way anybody else would.
    const id = await host.sendCard({ show: anime.show, ownerDid: selfDid });
    for (let i = 0; i < anime.queue.length; i += ADD_BATCH) {
      await host.sendUpdate(id, {
        action: "add",
        episodes: anime.queue.slice(i, i + ADD_BATCH),
      });
    }
  }
  $effect(() => {
    const latest = anime.activity.at(-1);
    const request = anime.syncRequest;
    // Who answers is per-CASE: a join-sync falls to the standing responder,
    // a targeted request to anyone but its requester (owner preferred) - so
    // the party answers a refreshed HOST too, instead of owner-only
    // answering that left everyone stuck whenever the owner was the one
    // who went stale.
    const joinedNeedsSync =
      latest?.action === "joined" &&
      anime.activitySeq !== syncedJoinCount &&
      selfDid === syncResponder(anime);
    const requestNeedsSync =
      !!request &&
      request.id !== syncedRequestId &&
      selfDid === syncResponderFor(anime, request.requesterDid);
    if (
      // The tile is the renderer: it owns the join-sync too, and this
      // card's player is not even mounted to read a position from.
      tilePresence.count > 0 ||
      (!joinedNeedsSync && !requestNeedsSync) ||
      anime.currentIndex === null
    )
      return;
    syncedJoinCount = anime.activitySeq;
    if (request) syncedRequestId = request.id;
    void send({
      action: "sync",
      index: anime.currentIndex,
      position:
        player?.currentTime() ??
        (tilePresence.count > 0
          ? livePosition(anime.position)
          : rendererPosition),
      playing: anime.playing,
      duration,
      atMs: Date.now(),
      ...(request
        ? { requestId: request.id, targetDid: request.requesterDid }
        : {}),
    });
  });

  async function runSearch() {
    const q = query.trim().slice(0, 100);
    if (!q || searching) return;
    searching = true;
    error = "";
    try {
      const results = await searchShows(q);
      await send({ action: "search", query: q, results }, "Searching…");
    } catch (err) {
      error =
        err instanceof UpstreamDownError
          ? upstreamDown(err)
          : "The search could not be read. AniList may have changed.";
    } finally {
      searching = false;
    }
  }

  async function pickShow(show: Show) {
    changingShow = false;
    await send({ action: "pick-show", show }, "Picking the show…");
  }

  async function loadEpisodes(showId: number) {
    episodesLoading = true;
    episodesError = "";
    try {
      episodeList = await fetchEpisodes(showId);
      if (!episodeList.length)
        episodesError = "AniList lists no aired episodes for this show yet.";
    } catch (err) {
      episodesError =
        err instanceof UpstreamDownError
          ? upstreamDown(err)
          : "The episode list could not be read.";
    } finally {
      episodesLoading = false;
    }
  }
  // Fetched once per show for any joined viewer, not only when the add panel
  // is open: Next and Previous walk the show's full list, so the list has to
  // be present wherever navigation can happen. Same cached episodes() call,
  // a direct request from every member's own browser.
  $effect(() => {
    const showId = anime.show?.id;
    if (!joined || !showId || showId === episodesLoadedFor) return;
    episodesLoadedFor = showId;
    episodeList = [];
    void loadEpisodes(showId);
  });

  /** Queue episodes in reducer-sized batches, sequentially: one update
   *  carries ADD_BATCH at most, and a season is several updates. */
  async function addEpisodes(list: Episode[]) {
    const room = QUEUE_CAP - anime.queue.length;
    const fresh = list
      .filter((ep) => !queuedNumbers.has(ep.number))
      .slice(0, Math.max(0, room));
    if (!fresh.length) return;
    for (let i = 0; i < fresh.length; i += ADD_BATCH) {
      const batch = fresh.slice(i, i + ADD_BATCH);
      await send(
        { action: "add", episodes: batch },
        `Adding episodes (${Math.min(i + batch.length, fresh.length)}/${fresh.length})…`
      );
    }
  }

  /** The seek lane of the control law only: the embed takes no playback
   *  rate, so "rate" is as good as none here (see watch-drift.ts). Never
   *  into an embed that is not moving: a seek into a stuck or stalling one
   *  shows a single new frame, and every five seconds that read as the
   *  episode skipping instead of playing. */
  function applyCorrection(correction: Correction | null) {
    if (!correction || !player || correction.action !== "seek") return;
    if (!player.moving()) return;
    // Seeks stay rate-limited: a correction storm is worse than drift.
    if (Date.now() - lastDriftSeekAt <= 5_000) return;
    lastDriftSeekAt = Date.now();
    player.seekLocal(correction.targetPosition);
  }

  $effect(() => {
    if (anime.closed) refreshRecreate();
  });
  // Keyed on the ID, not the episode object: the host hands cardState
  // through a state proxy, so `current` is a fresh object on EVERY fold and
  // an effect reading it re-ran on each play and pause, flagging the player
  // as loading again and flickering the card.
  $effect(() => {
    currentKey;
    playerLoading = true;
  });
  // A fresh mount of a PLAYING party (an F5, a room reopen) starts from the
  // folded position, which is only as fresh as the last action - ask a
  // member where the party actually is. The owner asks too: their own
  // folded state is exactly what went stale.
  let requestedMountResync = false;
  $effect(() => {
    if (
      requestedMountResync ||
      anime.closed ||
      !joined ||
      !anime.playing ||
      anime.currentIndex === null ||
      anime.members.size < 2 ||
      tilePresence.count > 0
    )
      return;
    requestedMountResync = true;
    const requestId = crypto.randomUUID();
    activeResyncId = requestId;
    void send({ action: "resync", requestId, requesterDid: selfDid });
  });
  onMount(() => {
    void host.storage
      .get("lang")
      .then((stored) => {
        if (stored === "jpn" || stored === "eng") lang = stored;
      })
      .catch(() => {
        // Storage is unreadable; subbed is the default either way.
      });
    refreshRecreate();
    const unsubscribeCardStates = host.onCardStateChange(refreshRecreate);
    const identityTimer = window.setInterval(() => {
      selfDid = host.selfDid();
    }, 250);
    const unwatchParty = watchParty({
      host,
      cardId: card.id,
      selfDid: () => selfDid,
      party: () => anime,
      send: (data) => void send(data),
    });
    return () => {
      window.clearInterval(identityTimer);
      unwatchParty();
      unsubscribeCardStates();
      const action = departureAction();
      if (action) void send(action);
    };
  });
</script>

<div
  class="w-full max-w-md space-y-2 rounded-lg border border-border bg-card p-3 text-card-foreground"
>
  {#if anime.closed}
    <div class="flex items-center justify-between gap-3">
      <p class="min-w-0 truncate text-xs text-muted-foreground">
        This party has ended{#if anime.show}: {anime.show.title}{/if}
      </p>
      {#if canRecreate}<Tip text="Start a new party with the same queue">
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            class="shrink-0 cursor-pointer rounded-md bg-muted px-2.5 py-1.5 text-xs hover:bg-muted/70"
            onclick={recreate}
            aria-label="Start a new party with the same queue">Start again</button
          >
        {/snippet}
      </Tip>{/if}
    </div>
  {:else}
    <!-- What is on, and who is here: the frame around the card already says
         which plugin this is. The poster stands in while no video does. -->
    <div class="flex items-center gap-3">
      {#if anime.show?.image && !picking && !(joined && current)}
        <img
          src={anime.show.image}
          alt=""
          class="aspect-[2/3] w-14 shrink-0 rounded-md bg-muted object-cover"
        />
      {/if}
      <div class="min-w-0 flex-1">
        {#if anime.show && !picking}
          <a
            href={`https://myanimelist.net/anime/${anime.show.id}`}
            target="_blank"
            rel="noreferrer"
            class="block truncate text-sm font-semibold hover:underline"
            >{anime.show.title}</a
          >
        {:else}
          <p class="text-sm font-semibold">Pick a show</p>
        {/if}
        <p class="truncate text-xs text-muted-foreground">
          {#if current}Episode {current.number} ·{/if}
          {anime.members.size} watching: {listeners.map((l) => l.name).join(", ")}
        </p>
      </div>
      {#if joined && anime.show && !anime.queue.length}
        <!-- Only while nothing is queued: the reducer refuses pick-show past
             that. -->
        <button
          type="button"
          class="shrink-0 cursor-pointer rounded-md px-2 py-1.5 text-xs {toolOff}"
          onclick={() => (changingShow = !changingShow)}
          >{changingShow ? "Cancel" : "Change show"}</button
        >
      {/if}
      <!-- With nothing queued there is no row of buttons for it below. -->
      {#if joined && (picking || !anime.queue.length)}{@render leaveButton()}{/if}
    </div>

    {#if picking}
      <!-- Members search for everyone (the results ride one update). The
           candidates are the party's: everyone sees what is being picked,
           only members get to pick. -->
      {#if joined}
        <form
          class="flex gap-1.5"
          onsubmit={(event) => {
            event.preventDefault();
            void runSearch();
          }}
        >
          <input
            class="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
            disabled={searching || pending !== null}
            bind:value={query}
            placeholder="Search for a show"
            aria-label="Search for a show"
          />
          <button
            class="h-8 shrink-0 cursor-pointer rounded-md bg-muted px-3 text-xs hover:bg-muted/70 disabled:opacity-60"
            disabled={searching || pending !== null}>Search</button
          >
        </form>
      {/if}
      {#if error}<p class="text-xs text-destructive">{error}</p>{/if}
      {#if anime.results.length}
        <div class="list grid max-h-80 grid-cols-3 gap-2 overflow-y-auto">
          {#each anime.results as show (show.id)}
            <button
              type="button"
              class="min-w-0 rounded-md p-1 text-left text-xs enabled:cursor-pointer enabled:hover:bg-muted"
              disabled={pending !== null || !joined}
              title={show.title}
              onclick={() => pickShow(show)}
            >
              <span class="block aspect-[2/3] w-full overflow-hidden rounded bg-muted">
                {#if show.image}
                  <img src={show.image} alt="" class="size-full object-cover" />
                {/if}
              </span>
              <span class="mt-1 line-clamp-2 h-8 leading-4">{show.title}</span>
            </button>
          {/each}
        </div>
      {:else if anime.query && !searching}
        <p class="text-xs text-muted-foreground">Nothing found.</p>
      {/if}
    {/if}

    {#if !joined}
      <button
        type="button"
        class="flex w-full cursor-pointer items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
        disabled={pending !== null}
        onclick={join}><LogIn class="size-4" />Join party</button
      >
    {:else}
      {#if current && !picking}
        {#if tilePresence.count > 0}
          <!-- ONE renderer at a time: while the call tile plays the party,
               this card only steers it. No second player, no split
               lifecycle. -->
          <p class="text-xs text-primary">Playing in the call</p>
          {@render controls(true)}
        {:else}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="relative"
            onpointerenter={() => (playerHover = true)}
            onpointerleave={() => (playerHover = false)}
          >
            <AnimePlayer
              bind:this={player}
              showId={anime.show?.id ?? null}
              episode={current.number}
              {lang}
              playing={anime.playing}
              position={transition?.position ?? syncPosition}
              onPosition={(value) => {
                localPosition = value;
                // Same drift correction as the call tile: local only, never
                // mid-handoff, never into a loading element. watch-drift.ts.
                if (!playerLoading && !transition) {
                  applyCorrection(
                    driftCorrection(
                      stateTick(anime),
                      clockEstimateFor(anime.tickBy),
                      anime.tickBy === selfDid,
                      { position: value, paused: !anime.playing },
                      Date.now()
                    )
                  );
                }
                // Released once the player is in step, or simply once it is
                // moving: a slow-starting embed begins late and may never
                // come within the window, and holding the handoff pinned the
                // player's position and kept drift correction off for good.
                // From the live position on, the drift law does the aligning.
                if (
                  transition &&
                  (handoffIsReadyToRelease(
                    playerLoading,
                    value,
                    transitionPosition,
                    duration
                  ) ||
                    (!playerLoading && player?.moving()))
                ) {
                  syncPosition = value;
                  transition = null;
                }
              }}
              onDuration={(value) => {
                if (value > 0) duration = value;
              }}
              onEnded={ended}
              onReady={() => (playerLoading = false)}
              onPlayable={() => (playerLoading = false)}
              onError={() => (playerLoading = false)}
              onNeedsClick={(on) => (playerNeedsClick = on)}
            />
            {#if playerLoading}
              <div
                class="pointer-events-none absolute inset-0 z-10 grid place-items-center"
                role="status"
                aria-label="Loading player"
              >
                <LoaderCircle class="size-6 animate-spin text-white/70" />
              </div>
            {/if}
            {@render controls(false)}
          </div>
        {/if}
      {/if}

      {#if anime.queue.length && !picking}
      <div class="flex items-center gap-1">
            <button
              type="button"
              class="{tool} gap-1.5 text-xs {panel === 'queue' ? toolOn : toolOff}"
              onclick={() => (panel = panel === "queue" ? null : "queue")}
              aria-expanded={panel === "queue"}
              aria-label={panel === "queue" ? "Hide queue" : "Show queue"}
              ><List class="size-4" />Queue <span class="tabular-nums opacity-70"
                >{anime.currentIndex !== null
                  ? `${anime.currentIndex + 1}/${anime.queue.length}`
                  : anime.queue.length}</span
              ></button
            >
          <button
            type="button"
            class="{tool} gap-1.5 text-xs {addOpen ? toolOn : toolOff}"
            onclick={() => (panel = addOpen ? null : "add")}
            aria-expanded={addOpen}
            aria-label={addOpen ? "Hide episodes" : "Add episodes"}
            ><ListPlus class="size-4" />Episodes</button
          >
        {@render leaveButton()}
      </div>
      {/if}

      {#if anime.show && !picking}
        {#if panel === "queue" && anime.queue.length}
          <div class="list max-h-56 overflow-y-auto" bind:this={queueList}>
            {#each anime.queue as episode, index (episode.number)}
              {@const isCurrent = index === anime.currentIndex}
              <div
                data-current={isCurrent || undefined}
                class="group/row flex items-center gap-1 rounded-md pr-1 {isCurrent
                  ? 'bg-primary/10'
                  : 'hover:bg-muted/60'}"
              >
                <button
                  class="min-w-0 flex-1 cursor-pointer truncate px-2 py-1.5 text-left text-xs disabled:opacity-60 {isCurrent
                    ? 'font-medium text-primary'
                    : ''}"
                  disabled={pending !== null}
                  aria-current={isCurrent || undefined}
                  onclick={() => send({ action: "select", index }, "Changing episode…")}
                  >Episode {episode.number}</button
                >
                <Tip text="Remove from queue">
                  {#snippet children(props)}
                    <button
                      {...props}
                      class="shrink-0 cursor-pointer rounded p-1.5 text-muted-foreground hover:text-destructive focus-visible:opacity-100 disabled:opacity-60 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100"
                      disabled={pending !== null}
                      onclick={() => send({ action: "remove", index }, "Removing episode…")}
                      aria-label="Remove episode {episode.number}"
                      ><Trash2 class="size-3.5" /></button
                    >
                  {/snippet}
                </Tip>
              </div>
            {/each}
          </div>
        {:else if addOpen}
          {#if episodesLoading}
            <p class="text-xs text-muted-foreground">Reading the episode list…</p>
          {:else if episodesError}
            <p class="text-xs text-destructive">{episodesError}</p>
          {:else}
            <div class="flex items-center justify-between gap-2">
              <p class="text-xs text-muted-foreground">
                {unqueued.length ? "Click an episode to queue it" : "Every episode is queued"}
              </p>
              {#if unqueued.length}
                <button
                  type="button"
                  class="shrink-0 cursor-pointer rounded-md bg-muted px-2.5 py-1.5 text-xs hover:bg-muted/70 disabled:opacity-60"
                  disabled={pending !== null}
                  onclick={() => addEpisodes(episodeList)}
                  >{anime.queue.length ? "Add the rest" : "Add all"} ({unqueued.length})</button
                >
              {/if}
            </div>
            <div
              class="list grid max-h-44 grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-1 overflow-y-auto"
            >
              {#each episodeList as episode (episode.number)}
                {@const queued = queuedNumbers.has(episode.number)}
                <button
                  type="button"
                  class="h-8 rounded-md text-xs tabular-nums {queued
                    ? 'bg-primary/10 text-primary'
                    : 'cursor-pointer bg-muted/60 hover:bg-muted disabled:opacity-60'}"
                  disabled={queued || pending !== null}
                  onclick={() => addEpisodes([episode])}
                  aria-label={queued
                    ? `Episode ${episode.number}, queued`
                    : `Add episode ${episode.number}`}>{episode.number}</button
                >
              {/each}
            </div>
          {/if}
        {/if}
      {/if}
    {/if}

    <!-- One line that is always there, so news never moves the card. -->
    <p class="h-4 truncate text-[11px] leading-4 text-muted-foreground" role="status">
      {#if pending}{pending}{:else if searching}Searching…{:else if joined && atLatest}Latest
        episode so far. New ones show up here as they air.{:else if latest}{latest.senderName}
        {latest.action}{#if latest.action === "picked"}&nbsp;{anime.show?.title}{:else if latest.episode !== null}&nbsp;episode {latest.episode}{/if}{/if}
    </p>
  {/if}
</div>

{#snippet leaveButton()}
  <Tip text={selfDid === anime.ownerDid ? "Disband party" : "Leave party"}>
    {#snippet children(props)}
      <button
        {...props}
        class="{tool} ml-auto text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
        disabled={pending !== null}
        onclick={() =>
          selfDid === anime.ownerDid
            ? send({ action: "close" }, "Disbanding party…")
            : send({ action: "leave" }, "Leaving party…")}
        aria-label={selfDid === anime.ownerDid ? "Disband party" : "Leave party"}
        >{#if selfDid === anime.ownerDid}<CircleOff class="size-4" />{:else}<LogOut
            class="size-4"
          />{/if}</button
      >
    {/snippet}
  </Tip>
{/snippet}

{#snippet controls(docked: boolean)}
  <AnimeSyncedControls
    playing={anime.playing}
    position={rendererPosition}
    duration={rendererDuration}
    {lang}
    visible={playerHover && !playerNeedsClick}
    {docked}
    onTogglePlay={() => void togglePlayback()}
    onPrevious={() => void previous()}
    onSkip={() => void goNext()}
    onSeek={(position) => void seekTo(position)}
    onSeekBy={(d) => void seekBy(d)}
    onToggleLang={docked ? undefined : () => void toggleLang()}
  />
{/snippet}

<style>
  .list {
    scrollbar-color: hsl(var(--muted-foreground) / 0.7) transparent;
    scrollbar-width: thin;
  }
</style>

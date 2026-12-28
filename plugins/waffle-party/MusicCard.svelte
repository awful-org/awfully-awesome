<script lang="ts">
  import { onMount, untrack } from "svelte";
  import {
    CircleOff,
    List,
    LoaderCircle,
    LogIn,
    LogOut,
    Shuffle,
    Trash2,
    Music,
  } from "@lucide/svelte";
  import type { HostApi } from "$lib/plugins/api";
  import type { Message } from "$lib/transport/transport.svelte";
  import { Tip } from "$lib/plugins/ui";
  import WafflePlayer from "./WafflePlayer.svelte";
  import WaffleSyncedControls from "./WaffleSyncedControls.svelte";
  import LoopButton, { tool, toolOff, toolOn } from "./LoopButton.svelte";
  import {
    initialState,
    PLAYLIST_BATCH,
    playlistIdFromUrl,
    seekTarget,
    stateTick,
    syncResponder,
    syncResponderFor,
    videoIdFromUrl,
    type MusicState,
  } from "./logic";
  import { driftSeekTarget, projectedTickPosition } from "./watch-drift";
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
  import { cachedTitle, fetchTitle } from "./titles";
  import {
    audioVolume,
    initializeAudioVolume,
    setAudioVolume,
  } from "./audio-volume.svelte";
import { watchParty } from "./party-watch";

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
  const music = $derived((cardState as MusicState | undefined) ?? initialState(null));
  let queueOpen = $state(false);
  let url = $state("");
  let error = $state("");
  let player = $state<WafflePlayer | null>(null);
  let playerHover = $state(false);
  let captions = $state(false);
  // Music-only: thumbnail instead of video, controls docked below - a view
  // preference of THIS device, never synced to the party.
  const MUSIC_ONLY_KEY = "waffle:music-only:v1";
  let musicOnly = $state(
    (() => {
      try {
        return localStorage.getItem(MUSIC_ONLY_KEY) === "1";
      } catch {
        return false;
      }
    })()
  );
  function toggleMusicOnly() {
    musicOnly = !musicOnly;
    try {
      localStorage.setItem(MUSIC_ONLY_KEY, musicOnly ? "1" : "0");
    } catch {
      // The choice just does not survive a reload.
    }
  }
  // Seeded from the shared position, then owned locally (the scrubber and
  // the renderer handoff both write it), so this must NOT track music.
  let localPosition = $state(untrack(() => music.position));
  // Shown instead of the player's own position while a player that took over
  // is still loading.
  let transition = $state<RendererHandoff | null>(null);
  let transitionNow = $state(Date.now());
  let activeResyncId = $state<string | null>(null);
  let duration = $state(0);
  let syncedJoinCount = 0;
  let syncedRequestId = "";
  let titles = $state<Record<string, string>>({});
  const volume = $derived(audioVolume.value);
  let pending = $state<string | null>(null);
  let playerLoading = $state(true);
  // Re-read on reconnect below, so it stays $state - it just must not
  // capture host reactively here.
  let selfDid = $state(untrack(() => host.selfDid()));
  let lastDriftSeekAt = 0;
  // Fresh clock offset to the current tick's author, for projection.
  $effect(() => {
    if (music.tickBy && music.tickBy !== selfDid) ensureClock(host, music.tickBy);
  });
  function partyPosition(): number {
    return (
      projectedTickPosition(
        stateTick(music),
        clockEstimateFor(music.tickBy),
        music.tickBy === selfDid,
        Date.now()
      ) ?? music.position
    );
  }
  // Where the player was last told to go. It moves only when `n` does, so
  // telling it is always deliberate: the party moved (`music.cue`), or this
  // surface took over from another at a known position. Letting go of a
  // position never moves it, and small drift is the loop's below.
  let aim = $state(untrack(() => ({ n: 0, position: partyPosition() })));
  function aimAt(position: number) {
    aim = { n: untrack(() => aim.n) + 1, position };
  }
  let lastCue = untrack(() => music.cue);
  // Before the player updates: it would otherwise load the next video at the
  // last one's position first.
  $effect.pre(() => {
    if (music.cue === lastCue) return;
    lastCue = music.cue;
    aimAt(untrack(partyPosition));
  });
  let departureSent = false;
  let canRecreate = $state(false);
  let refreshInFlight = false;
  let refreshQueued = false;
  let wasClosed = false;
  let hasRefreshed = false;
  const refreshRecreate = () => {
    if (!music.closed) {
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
          const state = item.state as MusicState | undefined;
          return (
            item.id !== card.id &&
            !!state &&
            !state.closed &&
            state.members.has(selfDid)
          );
        });
        canRecreate =
          music.closed &&
          music.queue.length > 0 &&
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
    music.currentIndex === null ? null : music.queue[music.currentIndex]
  );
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
      ? livePosition(music.position)
      : transition
        ? transitionPosition
        : localPosition;
  });
  const rendererDuration = $derived(
    tilePresence.count > 0
      ? liveDurationState.duration
      : transition?.duration || duration
  );
  const latest = $derived(music.activity.at(-1));
  let queueList = $state<HTMLElement | null>(null);
  // Open the queue on the track that is playing, not on the first of 200.
  $effect(() => {
    const list = queueList;
    void music.currentIndex;
    const row = list?.querySelector<HTMLElement>("[data-current]");
    if (list && row) list.scrollTop = row.offsetTop - list.offsetTop - list.clientHeight / 3;
  });
  const joined = $derived(music.members.has(selfDid));
  const pendingPlaylist = $derived(music.playlistRequests[0] ?? null);
  const listeners = $derived(
    Array.from(music.members.entries()).map(([did, name]) => ({
      did,
      name: did === music.ownerDid ? card.senderName : name,
    }))
  );

  $effect(() => {
    if (!transition?.playing) return;
    const timer = window.setInterval(() => (transitionNow = Date.now()), 250);
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    const response = music.syncResponse;
    if (
      !response ||
      response.targetDid !== selfDid ||
      response.id !== activeResyncId
    )
      return;
    activeResyncId = null;
    const position = untrack(partyPosition);
    aimAt(position);
    transition = {
      token: transition?.token ?? 0,
      position,
      duration: response.duration || transition?.duration || duration,
      playing: music.playing,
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
      // Nothing to park for a party with no current video.
      if (current !== null) {
        parkHandoff(
          current,
          player?.currentTime() ?? localPosition,
          duration,
          music.playing
        );
      }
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
    if (!joined || !current || music.closed) return;
    const requestId = selfDid === music.ownerDid ? "" : crypto.randomUUID();
    const takeover = takeParkedRendererControl(
      current,
      selfDid,
      music.ownerDid,
      requestId
    );
    if (takeover) {
      tileWasRendering = false;
      const h = takeover.handoff;
      // This is a fresh iframe even when the track did not change. Do not let
      // the previous card player's ready state release the handoff early.
      playerLoading = true;
      transition = h;
      transitionNow = Date.now();
      localPosition = h.position;
      aimAt(h.position);
      // Suppress the join-sync effect that fires next: the handoff already
      // covers the auto-join activity the tile just created.
      syncedJoinCount = music.activitySeq;
      if (takeover.update.action === "resync") activeResyncId = requestId;
      void send(takeover.update);
    } else if (tileWasRendering) {
      // The tile stood down but nothing was parked - a teardown-order race
      // (the player unmounting before the cleanup read it), an expired
      // handoff, anything. Its last PUBLISHED position is still the best
      // truth held anywhere; without this the fresh card player fell back
      // to the stale synced position, usually second 0 of the video.
      tileWasRendering = false;
      const live = livePosition(music.position);
      if (live > music.position + 3) {
        playerLoading = true;
        transition = {
          token: 0,
          position: live,
          duration: liveDurationState.duration || duration || 0,
          playing: music.playing,
          at: Date.now(),
        };
        transitionNow = Date.now();
        localPosition = live;
        aimAt(live);
        syncedJoinCount = music.activitySeq;
        const update = rendererSyncUpdate(
          selfDid,
          music.ownerDid,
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
    if (tilePresence.count > 0 || !joined || !current || music.closed) {
      host.setNowPlaying(null);
      return;
    }
    host.setNowPlaying({
      title: titles[current] ?? current,
      artist: "Waffle Party",
      artworkUrl: `https://i.ytimg.com/vi/${current}/hqdefault.jpg`,
      playing: music.playing,
      onPlay: () => void togglePlayback(),
      onPause: () => void togglePlayback(),
      onNext: () => void send({ action: "skip" }, "Skipping…"),
    });
    return () => host.setNowPlaying(null);
  });

  function departureAction(): { action: "close" | "leave" } | null {
    // The call tile is rendering the party: this card unmounting (scrolled
    // away, view switched) is NOT the user leaving. Closing here is what
    // froze the party the moment the owner joined a call.
    if (tilePresence.count > 0) return null;
    if (departureSent || music.closed || !joined) return null;
    departureSent = true;
    // Other members observe the host disconnect and apply the shared
    // reconnect grace; sending close here would bypass that protection.
    return selfDid === music.ownerDid ? null : { action: "leave" };
  }
  async function togglePlayback() {
    const position =
      player?.currentTime() ??
      (tilePresence.count > 0 ? livePosition(music.position) : rendererPosition);
    await send(
      { action: music.playing ? "pause" : "play", position, atMs: Date.now() },
      music.playing ? "Pausing…" : "Starting…"
    );
  }
  async function previous() {
    await send({ action: "previous" }, "Going to previous track…");
  }
  async function cycleLoop() {
    const mode =
      music.loop === "off" ? "track" : music.loop === "track" ? "queue" : "off";
    await send({ action: "loop", mode });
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
    if (music.currentIndex !== null)
      await send({ action: "ended", index: music.currentIndex, cue: music.cue });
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
          .filter(
            (item) => {
              const state = item.state as MusicState | undefined;
              return (
                item.id !== card.id &&
                !!state &&
                !state.closed &&
                state.members.has(selfDid)
              );
            }
          )
          .map((item) => host.sendUpdate(item.id, { action: "leave" }))
      );
    } catch (err) {
      console.warn("[waffle-party] joined party; old-party cleanup failed:", err);
    } finally {
      pending = null;
    }
  }
  function setVolume(value: number) {
    setAudioVolume(host.storage, value);
  }
  async function recreate() {
    if (!canRecreate || !music.queue.length) return;
    await host.sendCard({
      queue: music.queue,
      currentIndex: music.currentIndex ?? 0,
      ownerDid: selfDid,
    });
  }
  $effect(() => {
    const latest = music.activity.at(-1);
    const request = music.syncRequest;
    // Who answers is per-CASE: a join-sync falls to the standing responder,
    // a targeted request to anyone but its requester (owner preferred) - so
    // the party answers a refreshed HOST too, instead of owner-only
    // answering that left everyone stuck whenever the owner was the one
    // who went stale.
    const joinedNeedsSync =
      latest?.action === "joined" &&
      music.activitySeq !== syncedJoinCount &&
      selfDid === syncResponder(music);
    const requestNeedsSync =
      !!request &&
      request.id !== syncedRequestId &&
      selfDid === syncResponderFor(music, request.requesterDid);
    if (
      // The tile is the renderer: it owns the join-sync too, and this
      // card's player is not even mounted to read a position from.
      tilePresence.count > 0 ||
      (!joinedNeedsSync && !requestNeedsSync) ||
      music.currentIndex === null
    )
      return;
    syncedJoinCount = music.activitySeq;
    if (request) syncedRequestId = request.id;
    void send({
      action: "sync",
      index: music.currentIndex,
      position:
        player?.currentTime() ??
        (tilePresence.count > 0 ? livePosition(music.position) : rendererPosition),
      playing: music.playing,
      duration,
      atMs: Date.now(),
      ...(request
        ? { requestId: request.id, targetDid: request.requesterDid }
        : {}),
    });
  });
  // The member first in line for a request may not be playing the party at
  // the moment - their card scrolled away, another room open. If theirs has
  // not come after this long, anyone who is playing answers.
  const BACKUP_ANSWER_MS = 3_000;
  const openRequest = $derived(music.syncRequest?.id ?? null);
  $effect(() => {
    const id = openRequest;
    if (!id || !joined || tilePresence.count > 0) return;
    const timer = window.setTimeout(() => {
      const request = music.syncRequest;
      if (request?.id !== id || request.requesterDid === selfDid || music.currentIndex === null) return;
      void send({
        action: "sync",
        index: music.currentIndex,
        position: player?.currentTime() ?? localPosition,
        playing: music.playing,
        duration,
        atMs: Date.now(),
        requestId: id,
        targetDid: request.requesterDid,
      });
    }, BACKUP_ANSWER_MS);
    return () => window.clearTimeout(timer);
  });

  async function add() {
    const playlistId = playlistIdFromUrl(url.trim());
    if (playlistId) {
      error = "";
      url = "";
      await send({ action: "add-playlist", playlistId }, "Adding playlist…");
      return;
    }
    const videoId = videoIdFromUrl(url.trim());
    if (!videoId) {
      error = "Paste a supported YouTube video or playlist URL.";
      return;
    }
    error = "";
    url = "";
    await send({ action: "add", videoId }, "Adding track…");
  }
  const link = (id: string) => `https://www.youtube.com/watch?v=${id}`;
  // Through the SHARED session cache (titles.ts), not a per-card fetch:
  // every rendered card refetching every queue entry meant a refresh with a
  // few parties in history fired the whole backlog of oEmbed calls at once.
  async function resolveTitle(videoId: string) {
    if (titles[videoId]) return;
    titles[videoId] = cachedTitle(videoId) ?? "Loading title…";
    titles[videoId] = await fetchTitle(videoId);
  }
  $effect(() => {
    // A closed party is a tombstone in history: never fetch for it, only
    // show what the session cache already knows.
    if (music.closed) {
      for (const videoId of music.queue) {
        if (!titles[videoId]) titles[videoId] = cachedTitle(videoId) ?? videoId;
      }
      return;
    }
    for (const videoId of music.queue) void resolveTitle(videoId);
  });
  $effect(() => {
    current;
    playerLoading = true;
  });
  async function resolvePlaylist(videoIds: string[]) {
    if (!pendingPlaylist || selfDid !== music.ownerDid) return;
    const batches = Array.from(
      { length: Math.ceil(videoIds.length / PLAYLIST_BATCH) },
      (_, index) => videoIds.slice(index * PLAYLIST_BATCH, (index + 1) * PLAYLIST_BATCH)
    );
    for (const [index, batch] of batches.entries()) {
      await send(
        {
          action: "resolve-playlist",
          playlistId: pendingPlaylist,
          videoIds: batch,
          done: index === batches.length - 1,
        },
        `Adding playlist tracks (${Math.min((index + 1) * PLAYLIST_BATCH, videoIds.length)}/${videoIds.length})…`
      );
    }
  }
  $effect(() => {
    if (music.closed) refreshRecreate();
  });
  // A fresh mount of a PLAYING party (an F5, a room reopen) starts from the
  // folded position, which is only as fresh as the last action - ask a
  // member where the party actually is. The owner asks too: their own
  // folded state is exactly what went stale.
  let requestedMountResync = false;
  $effect(() => {
    if (
      requestedMountResync ||
      music.closed ||
      !joined ||
      !music.playing ||
      music.currentIndex === null ||
      music.members.size < 2 ||
      tilePresence.count > 0
    )
      return;
    requestedMountResync = true;
    const requestId = crypto.randomUUID();
    activeResyncId = requestId;
    void send({ action: "resync", requestId, requesterDid: selfDid });
  });
  onMount(() => {
    void initializeAudioVolume(host.storage);
    refreshRecreate();
    const unsubscribeCardStates = host.onCardStateChange(refreshRecreate);
    const identityTimer = window.setInterval(() => {
      selfDid = host.selfDid();
    }, 250);
    const unwatchParty = watchParty({
      host,
      cardId: card.id,
      selfDid: () => selfDid,
      party: () => music,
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

{#snippet cover(videoId: string)}
  <img
    src={`https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`}
    alt=""
    loading="lazy"
    class="aspect-video w-full object-cover"
  />
{/snippet}

<div
  class="w-full max-w-md space-y-2 rounded-lg border border-border bg-card p-3 text-card-foreground"
>
  {#if music.closed}
    <div class="flex items-center justify-between gap-3">
      <p class="text-xs text-muted-foreground">The party is over.. heh..~</p>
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
         which plugin this is. -->
    <div class="min-w-0">
      {#if current}
        <a
          href={link(current)}
          target="_blank"
          rel="noreferrer"
          class="block truncate text-sm font-semibold hover:underline"
          >{titles[current] ?? "Loading title…"}</a
        >
      {:else}
        <p class="text-sm font-semibold">
          {pendingPlaylist ? "Loading playlist…" : "Nothing playing"}
        </p>
      {/if}
      <p class="truncate text-xs text-muted-foreground">
        {music.members.size} listening: {listeners.map((l) => l.name).join(", ")}
      </p>
    </div>

    {#if !joined}
      {#if current}<div class="overflow-hidden rounded-md">{@render cover(current)}</div>{/if}
      <button
        type="button"
        class="flex w-full cursor-pointer items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
        disabled={pending !== null}
        onclick={join}><LogIn class="size-4" />Join party</button
      >
    {:else}
      {#if tilePresence.count > 0}
        <!-- ONE renderer at a time: while the call tile plays the party, this
             card only steers it. No second player, no split lifecycle. -->
        <p class="text-xs text-primary">Playing in the call</p>
        {#if current}{@render controls(true)}{/if}
      {:else if current}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="relative"
        onpointerenter={() => (playerHover = true)}
        onpointerleave={() => (playerHover = false)}
      >
      <WafflePlayer
        bind:this={player}
        videoId={current}
        playing={music.playing}
        position={aim.position}
        cue={aim.n}
        {volume}
        controls={false}
        {captions}
        cover={musicOnly && current
          ? `https://i.ytimg.com/vi/${current}/hqdefault.jpg`
          : null}
        onPosition={(value) => {
          localPosition = value;
          // Same drift correction as the call tile: local seek only, never
          // mid-handoff, never into a loading iframe. See watch-drift.ts.
          if (!playerLoading && !transition) {
            const target = driftSeekTarget(
              stateTick(music),
              clockEstimateFor(music.tickBy),
              music.tickBy === selfDid,
              { position: value, paused: !music.playing },
              Date.now()
            );
            if (target !== null && Date.now() - lastDriftSeekAt > 5000) {
              lastDriftSeekAt = Date.now();
              player?.seekLocal(target);
            }
          }
          if (
            transition &&
            handoffIsReadyToRelease(
              playerLoading,
              value,
              transitionPosition,
              duration
            )
          )
            transition = null;
        }}
        onDuration={(value) => {
          if (value > 0) duration = value;
        }}
        onEnded={ended}
        onReady={() => (playerLoading = false)}
        onPlayable={() => (playerLoading = false)}
        onError={() => (playerLoading = false)}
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
      {#if !musicOnly}{@render controls(false)}{/if}
      </div>
      {#if musicOnly}{@render controls(true)}{/if}
      {:else if !pendingPlaylist}
        <p class="py-4 text-center text-xs text-muted-foreground">
          The queue is empty. Add a video, or use /play.
        </p>
      {/if}

      <div class="flex items-center gap-1">
        <button
          type="button"
          class="{tool} gap-1.5 text-xs {queueOpen ? toolOn : toolOff}"
          onclick={() => (queueOpen = !queueOpen)}
          aria-expanded={queueOpen}
          aria-label={queueOpen ? "Hide queue" : "Show queue"}
          ><List class="size-4" />Queue <span class="tabular-nums opacity-70"
            >{music.currentIndex !== null
              ? `${music.currentIndex + 1}/${music.queue.length}`
              : music.queue.length}</span
          ></button
        >
        <LoopButton mode={music.loop} disabled={pending !== null} onclick={cycleLoop} />
        {#if music.queue.length > 1}
          <Tip text="Shuffle queue (for everyone)">
            {#snippet children(props)}
              <button
                {...props}
                class="{tool} {toolOff}"
                disabled={pending !== null}
                onclick={() => send({ action: "shuffle" }, "Shuffling…")}
                aria-label="Shuffle queue (for everyone)"><Shuffle class="size-4" /></button
              >
            {/snippet}
          </Tip>
        {/if}
        <Tip text={musicOnly ? "Show the video (only you)" : "Music only (only you)"}>
          {#snippet children(props)}
            <button
              {...props}
              class="{tool} {musicOnly ? toolOn : toolOff}"
              onclick={toggleMusicOnly}
              aria-label={musicOnly ? "Show the video (only you)" : "Music only (only you)"}
              aria-pressed={musicOnly}><Music class="size-4" /></button
            >
          {/snippet}
        </Tip>
        <Tip text={selfDid === music.ownerDid ? "Disband party" : "Leave party"}>
          {#snippet children(props)}
            <button
              {...props}
              class="{tool} ml-auto text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              disabled={pending !== null}
              onclick={() =>
                selfDid === music.ownerDid
                  ? send({ action: "close" }, "Disbanding party…")
                  : send({ action: "leave" }, "Leaving party…")}
              aria-label={selfDid === music.ownerDid ? "Disband party" : "Leave party"}
              >{#if selfDid === music.ownerDid}<CircleOff class="size-4" />{:else}<LogOut
                  class="size-4"
                />{/if}</button
            >
          {/snippet}
        </Tip>
      </div>

      {#if queueOpen}
        <form
          class="flex gap-1.5"
          onsubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <input
            class="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
            disabled={pending !== null}
            bind:value={url}
            aria-label="YouTube video or playlist link"
            placeholder="YouTube video or playlist link"
          />
          <button
            class="h-8 shrink-0 cursor-pointer rounded-md bg-muted px-3 text-xs hover:bg-muted/70 disabled:opacity-60"
            disabled={pending !== null}
            aria-label="Add to queue">Add</button
          >
        </form>
        {#if error}<p class="text-xs text-destructive">{error}</p>{/if}
        <div class="queue-list max-h-56 overflow-y-auto" bind:this={queueList}>
          {#each music.queue as videoId, index (index)}
            {@const isCurrent = index === music.currentIndex}
            <div
              data-current={isCurrent || undefined}
              class="group/row flex items-center gap-1 rounded-md pr-1 {isCurrent
                ? 'bg-primary/10'
                : 'hover:bg-muted/60'}"
            >
              <button
                class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 p-1 text-left text-xs disabled:opacity-60"
                disabled={pending !== null}
                aria-current={isCurrent || undefined}
                onclick={() => send({ action: "select", index }, "Changing track…")}
              >
                <span class="w-14 shrink-0 overflow-hidden rounded">{@render cover(videoId)}</span>
                <span class="min-w-0 flex-1 truncate {isCurrent ? 'font-medium text-primary' : ''}"
                  >{titles[videoId] ?? "Loading title…"}</span
                >
              </button>
              <Tip text="Remove from queue">
                {#snippet children(props)}
                  <button
                    {...props}
                    class="shrink-0 cursor-pointer rounded p-1.5 text-muted-foreground hover:text-destructive focus-visible:opacity-100 disabled:opacity-60 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100"
                    disabled={pending !== null}
                    onclick={() => send({ action: "remove", index }, "Removing track…")}
                    aria-label="Remove {titles[videoId] ?? 'track'}"><Trash2 class="size-3.5" /></button
                  >
                {/snippet}
              </Tip>
            </div>
          {/each}
        </div>
      {/if}
    {/if}

    <!-- One line that is always there, so news never moves the card. -->
    <p class="h-4 truncate text-[11px] leading-4 text-muted-foreground" role="status">
      {#if pending}{pending}{:else if pendingPlaylist}Reading playlist…{:else if latest}{latest.senderName}
        {latest.action}{#if latest.videoId}&nbsp;{titles[latest.videoId] ??
            cachedTitle(latest.videoId) ??
            "a video"}{/if}{/if}
    </p>
  {/if}

  {#if !music.closed && selfDid === music.ownerDid && pendingPlaylist}
    <!-- The owner's playlist resolver: a hidden cue-only player that exists
         to read the playlist's video ids and feed resolve-playlist batches.
         Separate from the visible player, so a playlist added mid-track (or
         while the call tile renders) resolves too. Keyed so each queued
         playlist gets a fresh iframe (the cue happens in onReady). -->
    {#key pendingPlaylist}
      <WafflePlayer
        videoId={null}
        playlistId={pendingPlaylist}
        playing={false}
        position={0}
        volume={0}
        controls={false}
        hidden
        onPlaylist={resolvePlaylist}
      />
    {/key}
  {/if}
</div>

{#snippet controls(docked: boolean)}
  <WaffleSyncedControls
    playing={music.playing}
    position={rendererPosition}
    duration={rendererDuration}
    {volume}
    {captions}
    visible={playerHover}
    {docked}
    onTogglePlay={() => void togglePlayback()}
    onPrevious={() => void previous()}
    onSkip={() => void send({ action: "skip" }, "Skipping…")}
    onSeek={(position) => void seekTo(position)}
    onSeekBy={(d) => void seekBy(d)}
    onVolume={setVolume}
    onToggleCaptions={docked ? undefined : () => (captions = !captions)}
  />
{/snippet}

<style>
  .queue-list {
    scrollbar-color: hsl(var(--muted-foreground) / 0.7) transparent;
    scrollbar-width: thin;
  }

  .queue-list::-webkit-scrollbar {
    width: 8px;
  }

  .queue-list::-webkit-scrollbar-thumb {
    background: hsl(var(--muted-foreground) / 0.7);
    border-radius: 999px;
  }
</style>

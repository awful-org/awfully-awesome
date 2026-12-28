<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { LogIn } from "@lucide/svelte";
  import type { HostApi } from "$lib/plugins/api";
  import type { Message } from "$lib/transport/transport.svelte";
  import { Tip } from "$lib/plugins/ui";
  import WafflePlayer from "./WafflePlayer.svelte";
  import WaffleSyncedControls from "./WaffleSyncedControls.svelte";
  import {
    initialState,
    seekTarget,
    stateTick,
    syncResponder,
    syncResponderFor,
    type MusicState,
  } from "./logic";
  import { driftSeekTarget, projectedTickPosition } from "./watch-drift";
  import { clockEstimateFor, ensureClock } from "./clock";
  import {
    tilePresence,
    publishLiveDuration,
    publishLivePosition,
    registerPositionSource,
    parkHandoff,
    takeLiveRendererControl,
  } from "./tile-presence.svelte";
  import {
    audioVolume,
    initializeAudioVolume,
    setAudioVolume,
  } from "./audio-volume.svelte";
  import { cachedTitle, fetchTitle } from "./titles";
  import { isPartyOnScreen, watchParty } from "./party-watch";

  interface Props {
    card: Message;
    cardState: unknown;
    host: HostApi;
    /** The host mirrors the call chrome: controls show while the mouse
     *  moves over the call section and hide with the call's own controls. */
    chromeVisible?: boolean;
  }
  let { card, cardState, host, chromeVisible = true }: Props = $props();
  // cardState can transiently be undefined (a mid-build state read); an
  // empty party renders inert instead of throwing on every field access.
  const music = $derived((cardState as MusicState | undefined) ?? initialState(null));

  const selfDid = untrack(() => host.selfDid());
  const joined = $derived(music.members.has(selfDid));
  const current = $derived(
    music.currentIndex === null ? null : music.queue[music.currentIndex]
  );

  let player = $state<WafflePlayer | null>(null);

  // This tile content only mounts after the user CLICKED the grid tile to
  // join it (click-to-join like screen shares) - that click is the intent,
  // so join the party too instead of showing a second Join button.
  let autoJoined = false;
  $effect(() => {
    if (autoJoined || joined || !current || music.closed) return;
    autoJoined = true;
    void send({ action: "join" });
  });
  const volume = $derived(audioVolume.value);
  let localPosition = $state(0);
  let duration = $state(0);
  let captions = $state(false);
  let lastDriftSeekAt = 0;
  // Keep a fresh clock offset to whoever wrote the current tick, so its
  // position projects onto this machine's clock.
  $effect(() => {
    if (music.tickBy && music.tickBy !== selfDid) ensureClock(host, music.tickBy);
  });
  // Where the party is RIGHT NOW per the tick, not where it was when the
  // tick was written. Recomputes when the state changes; between changes
  // the drift loop below keeps the player honest.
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
  let playerLoading = $state(true);
  let activeResyncId = $state<string | null>(null);
  // Take the card's position over only once, when this becomes the renderer.
  let handoffConsumed = $state(false);
  // Seeded from the current video; the effect below keeps it in step, so
  // this initial read is deliberately untracked.
  let handoffVideo = $state<string | null>(untrack(() => current));
  $effect(() => {
    if (current === handoffVideo) return;
    handoffVideo = current;
    playerLoading = true;
    activeResyncId = null;
  });
  $effect(() => {
    if (!joined || !current) {
      handoffConsumed = false;
      return;
    }
    if (handoffConsumed) return;
    handoffConsumed = true;
    // Capture the card's live source BEFORE this tile increments presence and
    // makes the card stand down. Waiting even one microtask can miss that
    // source on the second chat -> tile transition.
    const requestId = selfDid === music.ownerDid ? "" : crypto.randomUUID();
    const takeover = takeLiveRendererControl(
      current,
      music.position,
      selfDid,
      music.ownerDid,
      requestId
    );
    playerLoading = true;
    aimAt(takeover.position);
    // Every renderer switch gets an authoritative network position too. The
    // owner publishes its captured time; listeners ask the owner to answer.
    if (takeover.update.action === "resync") activeResyncId = requestId;
    // The owner's says where the party is; saying it again when everyone is
    // already there only makes their players jump.
    if (
      takeover.update.action === "resync" ||
      music.tickAtMs === null ||
      Math.abs(untrack(partyPosition) - takeover.position) > 3
    )
      void send(takeover.update);
    syncedJoinCount = music.activitySeq;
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
    aimAt(untrack(partyPosition));
    if (response.duration > 0) {
      duration = response.duration;
      publishLiveDuration(response.duration);
    }
  });
  $effect(() => {
    void initializeAudioVolume(host.storage);
  });
  function setVolume(value: number) {
    setAudioVolume(host.storage, value);
  }

  // While this tile exists, it IS the party's renderer: the chat card
  // mounts no player, shows "Rendering in the call", and skips its
  // lifecycle side effects (its unmount closing the party as the owner is
  // what froze everything the moment the owner joined a call).
  $effect(() => {
    if (!joined || !current) return;
    // untrack: `count += 1` READS the state it writes, which makes this
    // effect depend on itself - increment, re-run, decrement, forever. That
    // loop pegged the main thread and ate every click.
    untrack(() => (tilePresence.count += 1));
    const unregister = registerPositionSource(() =>
      player ? player.currentTime() : localPosition
    );
    return () => {
      // Leaving the call: hand the live position to whichever surface
      // renders next, or the party restarts from the stale synced state.
      parkHandoff(
        current,
        player ? player.currentTime() : localPosition,
        duration,
        untrack(() => music.playing)
      );
      unregister();
      untrack(() => (tilePresence.count -= 1));
    };
  });

  // Lock screen / media keys: the RENDERER owns the OS media surface, and
  // the handlers fire SYNCED actions - a headset pause pauses the party
  // for everyone, exactly like the in-tile controls.
  let npTitle = $state("");
  $effect(() => {
    const id = current;
    if (!id) return;
    npTitle = cachedTitle(id) ?? id;
    void fetchTitle(id).then((t) => {
      if (current === id) npTitle = t;
    });
  });
  $effect(() => {
    if (!joined || !current) {
      host.setNowPlaying(null);
      return;
    }
    host.setNowPlaying({
      title: npTitle,
      artist: "Waffle Party",
      artworkUrl: `https://i.ytimg.com/vi/${current}/hqdefault.jpg`,
      playing: music.playing,
      onPlay: () => void togglePlayback(),
      onPause: () => void togglePlayback(),
      onNext: () => void skip(),
      onPrevious: () => void previous(),
    });
    return () => host.setNowPlaying(null);
  });

  // Owner duty the card normally performs, mirrored here because the card
  // stands down while the tile renders: when someone joins, ship them the
  // authoritative position.
  let syncedJoinCount = 0;
  let syncedRequestId = "";
  $effect(() => {
    const latest = music.activity.at(-1);
    const request = music.syncRequest;
    // Same per-case responder rule as the card: see MusicCard's twin effect.
    const joinedNeedsSync =
      latest?.action === "joined" &&
      music.activitySeq !== syncedJoinCount &&
      selfDid === syncResponder(music);
    const requestNeedsSync =
      !!request &&
      request.id !== syncedRequestId &&
      selfDid === syncResponderFor(music, request.requesterDid);
    if (
      (!joinedNeedsSync && !requestNeedsSync) ||
      music.currentIndex === null
    )
      return;
    syncedJoinCount = music.activitySeq;
    if (request) syncedRequestId = request.id;
    void send({
      action: "sync",
      index: music.currentIndex,
      position: player?.currentTime() ?? localPosition,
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
    if (!id || !joined) return;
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

  onMount(() => {
    const off = watchParty({
      host,
      cardId: card.id,
      selfDid: () => selfDid,
      party: () => music,
      send: (data) => void send(data),
    });
    // Read here: the props are gone once this has unmounted.
    const cardId = card.id;
    const api = host;
    return () => {
      const leaves = !music.closed && joined && selfDid !== music.ownerDid;
      off();
      // Closed this tile with no chat card to go on playing: they left, and
      // should not stay listed (nor hold the tile open for everyone else).
      if (leaves)
        void tick().then(() => {
          if (!isPartyOnScreen(cardId))
            api.sendUpdate(cardId, { action: "leave" }).catch((err) =>
              console.warn("[waffle-party] could not leave:", err)
            );
        });
    };
  });

  async function send(data: unknown) {
    try {
      await host.sendUpdate(card.id, data);
    } catch (err) {
      console.error("[waffle-party] tile update failed:", err);
    }
  }

  async function togglePlayback() {
    const position = player?.currentTime() ?? localPosition;
    await send({
      action: music.playing ? "pause" : "play",
      position,
      atMs: Date.now(),
    });
  }

  async function skip() {
    await send({ action: "skip" });
  }

  async function previous() {
    await send({ action: "previous" });
  }

  async function seekTo(position: number) {
    await send({ action: "seek", position, atMs: Date.now() });
  }

  async function seekBy(delta: number) {
    const at = player?.currentTime() ?? localPosition;
    await seekTo(seekTarget(at, delta, duration));
  }

  async function ended() {
    if (music.currentIndex !== null)
      await send({ action: "ended", index: music.currentIndex, cue: music.cue });
  }

</script>

<div class="group/tile relative flex h-full w-full flex-col bg-black">
  {#if !joined}
    <div class="grid h-full w-full place-items-center">
      <Tip text="Join party">
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            onclick={(e) => {
              e.stopPropagation();
              void send({ action: "join" });
            }}
            aria-label="Join party"
            class="pointer-events-auto cursor-pointer rounded-full border border-border bg-background/95 p-2 text-foreground shadow-sm hover:border-primary/60"
          >
            <LogIn class="size-4" />
          </button>
        {/snippet}
      </Tip>
    </div>
  {:else if current}
    <div class="waffle-tile-player absolute inset-0">
      <WafflePlayer
        bind:this={player}
        videoId={current}
        playing={music.playing}
        position={aim.position}
        cue={aim.n}
        {volume}
        controls={false}
        {captions}
        onPosition={(p) => {
          localPosition = p;
          publishLivePosition(p, music.playing);
          // Drift correction, once a second on the reporter's beat: seek
          // only when the projected party position and this player disagree
          // past the watch library's threshold. Rate nudges do not exist on
          // YouTube (fractional rates round away), and a correction never
          // fires into a loading iframe.
          if (!playerLoading) {
            const target = driftSeekTarget(
              stateTick(music),
              clockEstimateFor(music.tickBy),
              music.tickBy === selfDid,
              { position: p, paused: !music.playing },
              Date.now()
            );
            if (target !== null && Date.now() - lastDriftSeekAt > 5000) {
              lastDriftSeekAt = Date.now();
              player?.seekLocal(target);
            }
          }
        }}
        onDuration={(d) => {
          duration = d;
          publishLiveDuration(d);
        }}
        onReady={() => (playerLoading = false)}
        onPlayable={() => (playerLoading = false)}
        onError={() => (playerLoading = false)}
        onEnded={ended}
      />
    </div>
    <!-- No shield needed: the host renders this tile in a pointer-events-
         none layer, so YouTube's own (unsyncable) UI is unreachable by
         construction - only elements that re-enable pointer events act. -->

    <!-- The shared synced chrome: seek bar and transport
         buttons. pointer-events discipline lives inside the component -
         hidden chrome stays pass-through so clicking the tile still
         focuses it like every other stream. -->
    <WaffleSyncedControls
      playing={music.playing}
      position={localPosition}
      {duration}
      {volume}
      {captions}
      visible={chromeVisible}
      nameBelow
      queueLabel={music.currentIndex !== null
        ? `${music.currentIndex + 1}/${music.queue.length}`
        : ""}
      onTogglePlay={() => void togglePlayback()}
      onPrevious={() => void previous()}
      onSkip={() => void skip()}
      onSeek={(p) => void seekTo(p)}
      onSeekBy={(d) => void seekBy(d)}
      onVolume={setVolume}
      onToggleCaptions={() => (captions = !captions)}
    />
  {:else}
    <div
      class="grid h-full w-full place-items-center font-mono text-xs text-muted-foreground"
    >
      Queue is empty - /play something
    </div>
  {/if}
</div>

<style>
  .waffle-tile-player :global(> div),
  .waffle-tile-player :global(> div > div) {
    height: 100%;
    min-height: 0;
    aspect-ratio: auto;
    border: none;
    border-radius: 0;
  }
  .waffle-tile-player :global(iframe) {
    width: 100%;
    height: 100%;
  }
</style>

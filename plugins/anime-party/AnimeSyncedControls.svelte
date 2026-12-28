<script lang="ts">
  import {
    Play,
    Pause,
    SkipBack,
    SkipForward,
    RotateCcw,
    RotateCw,
    Languages,
  } from "@lucide/svelte";
  import { Tip } from "$lib/plugins/ui";
  import type { Lang } from "./anilist";

  interface Props {
    playing: boolean;
    /** Live playback position; the slider follows it unless dragging. */
    position: number;
    duration: number;
    /**
     * Audio language of THIS viewer's stream. Sub and dub are two different
     * embeds on the provider, so the choice is per-viewer and local: nothing
     * about it is sent to the room, and a friend can watch dubbed while you
     * watch subbed on the same synchronized second.
     */
    lang: Lang;
    /** Chrome visibility - the tile mirrors the call's chrome, the card its
     *  own hover. Hidden chrome is also pointer-inert, so the surface
     *  underneath keeps its own click behavior. */
    visible: boolean;
    /** Leave the bottom edge clear: the call draws the tile's name there. */
    nameBelow?: boolean;
    /** Render the bar on its own, always visible, instead of over the
     *  video. The `visible` prop is ignored. */
    docked?: boolean;
    /** "3/12" queue readout; empty hides it. */
    queueLabel?: string;
    onTogglePlay: () => void;
    onPrevious: () => void;
    onSkip: () => void;
    onSeek: (position: number) => void;
    /** Relative nudge; the parent clamps via seekTarget. */
    onSeekBy: (delta: number) => void;
    /** Absent where no video plays: the choice reloads this one's. */
    onToggleLang?: () => void;
  }
  let {
    playing,
    position,
    duration,
    lang,
    visible,
    nameBelow = false,
    docked = false,
    queueLabel = "",
    onTogglePlay,
    onPrevious,
    onSkip,
    onSeek,
    onSeekBy,
    onToggleLang,
  }: Props = $props();

  const langLabel = $derived(lang === "eng" ? "Dub" : "Sub");

  let seeking = $state(false);
  let seekValue = $state(0);
  $effect(() => {
    if (!seeking) seekValue = position;
  });

  // Hover preview: the timestamp you'd jump to if you clicked here.
  let hoverTime = $state<number | null>(null);
  let hoverX = $state(0);
  function onSeekHover(event: PointerEvent): void {
    const el = event.currentTarget as HTMLInputElement;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width)
    );
    hoverTime = ratio * Math.max(duration, 1);
    hoverX = ratio * rect.width;
  }

  function fmt(s: number): string {
    if (!Number.isFinite(s) || s < 0) return "0:00";
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return `${m}:${r.toString().padStart(2, "0")}`;
  }
</script>

<!-- The synced control chrome both anime surfaces share. Over a video the
     root is pointer-inert; only the controls opt back in, so the surface
     underneath keeps its click behavior. Every control here acts on the
     WHOLE party except the audio language, which is this device's own. There
     is no volume slider: the embed takes no volume command, so loudness is
     the system's or the tab's. -->
{#snippet transport()}
    <div class="relative">
      {#if hoverTime !== null}
        <span
          class="pointer-events-none absolute bottom-full mb-1.5 -translate-x-1/2 rounded bg-black/85 px-1.5 py-0.5 font-mono text-[10px] text-white"
          style="left: {hoverX}px"
        >
          {fmt(hoverTime)}
        </span>
      {/if}
      <input
        type="range"
        min="0"
        max={Math.max(duration, 1)}
        step="1"
        bind:value={seekValue}
        oninput={() => (seeking = true)}
        onchange={() => {
          seeking = false;
          onSeek(seekValue);
        }}
        onpointermove={onSeekHover}
        onpointerleave={() => (hoverTime = null)}
        aria-label="Seek (for everyone)"
        class="h-1 w-full cursor-pointer accent-white"
      />
    </div>
    <div class="flex items-center gap-1">
      <Tip text="Previous episode">
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            onclick={onPrevious}
            aria-label="Previous episode"
            class="cursor-pointer rounded p-1.5 text-white/85 transition hover:bg-white/15 hover:text-white"
          >
            <SkipBack class="size-3.5" />
          </button>
        {/snippet}
      </Tip>
      <Tip text={playing ? "Pause for everyone" : "Play for everyone"}>
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            onclick={onTogglePlay}
            aria-label={playing ? "Pause for everyone" : "Play for everyone"}
            class="cursor-pointer rounded p-1 text-white transition hover:bg-white/15"
          >
            {#if playing}<Pause class="size-5 fill-current" />{:else}<Play
                class="size-5 fill-current"
              />{/if}
          </button>
        {/snippet}
      </Tip>
      <Tip text="Next episode">
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            onclick={onSkip}
            aria-label="Next episode"
            class="cursor-pointer rounded p-1.5 text-white/85 transition hover:bg-white/15 hover:text-white"
          >
            <SkipForward class="size-3.5" />
          </button>
        {/snippet}
      </Tip>
      <span class="hidden items-center gap-1 @sm:flex">
      <Tip text="Back 10s (for everyone)">
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            onclick={() => onSeekBy(-10)}
            aria-label="Back 10 seconds (for everyone)"
            class="cursor-pointer rounded p-1.5 text-white/85 transition hover:bg-white/15 hover:text-white"
          >
            <RotateCcw class="size-3.5" />
          </button>
        {/snippet}
      </Tip>
      <Tip text="Forward 10s (for everyone)">
        {#snippet children(props)}
          <button
            type="button"
            {...props}
            onclick={() => onSeekBy(10)}
            aria-label="Forward 10 seconds (for everyone)"
            class="cursor-pointer rounded p-1.5 text-white/85 transition hover:bg-white/15 hover:text-white"
          >
            <RotateCw class="size-3.5" />
          </button>
        {/snippet}
      </Tip>
      </span>
      <span class="ml-1 whitespace-nowrap font-mono text-[10px] tabular-nums text-white/80">
        {fmt(seekValue)} / {fmt(duration)}
      </span>
      <span class="ml-auto flex items-center gap-1.5">
        <!-- Sub or dub. Local: the party is synchronized on the episode and
             the second, not on which audio track your own browser fetched. -->
        {#if onToggleLang}<Tip text="Audio: {langLabel} (only you)">
          {#snippet children(props)}
            <button
              type="button"
              {...props}
              onclick={onToggleLang}
              aria-label="Audio: {langLabel} (only you)"
              class="flex cursor-pointer items-center gap-1 rounded px-1.5 py-1.5 font-mono text-[10px] text-white/85 transition hover:bg-white/15 hover:text-white"
            >
              <Languages class="size-3.5" />
              {langLabel}
            </button>
          {/snippet}
        </Tip>{/if}
      </span>
      {#if queueLabel}
        <span class="font-mono text-[10px] text-white/70">{queueLabel}</span>
      {/if}
    </div>
{/snippet}

{#if docked}
  <!-- Dark, so the white buttons read in both themes. -->
  <div class="@container flex flex-col gap-1 rounded-md bg-black/90 px-3 py-2">
    {@render transport()}
  </div>
{:else}
<div class="@container pointer-events-none absolute inset-0 z-20">
  <!-- focus-within keeps the bar shown after a click; it has to keep it
       CLICKABLE too. With only the opacity forced, the call chrome idling
       left a fully visible bar that ignored the pointer, which read as the
       play button breaking until the mouse moved. -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    onclick={(e) => e.stopPropagation()}
    class="absolute inset-x-0 bottom-0 flex flex-col gap-1 rounded-b-md bg-gradient-to-t from-black/90 via-black/60 to-transparent px-3 pt-10 transition-opacity {nameBelow
      ? 'pb-9'
      : 'pb-2'} focus-within:pointer-events-auto focus-within:opacity-100 {visible
      ? 'pointer-events-auto opacity-100'
      : 'pointer-events-none opacity-0'}"
  >
    {@render transport()}
  </div>
</div>
{/if}

<script lang="ts">
  import { buildWaveform, moveClip, moveEnd, moveStart, type CropSelection } from "./crop";

  interface Props {
    source: AudioBuffer;
    selection: CropSelection;
    maxClipSeconds: number;
    /** Where the preview is, in seconds of the source, or null. */
    playhead: number | null;
    onChange: (selection: CropSelection) => void;
    /** A drag began, and later ended. */
    onGrab: () => void;
    onRelease: () => void;
  }

  let { source, selection, maxClipSeconds, playhead, onChange, onGrab, onRelease }: Props = $props();

  type Part = "start" | "end" | "clip" | "overview";
  const BARS = 96;
  const KEY_STEP = 0.01;
  const KEY_STEP_BIG = 0.1;

  // svelte-ignore state_referenced_locally -- the source is fixed for this mount
  const duration = source.duration;
  // A clip is a sliver of a long source: the wave then shows a stretch around
  // it, and a strip of the whole source above picks which.
  // svelte-ignore state_referenced_locally -- the host's limit does not change
  const span = Math.min(duration, maxClipSeconds * 3);
  const long = span < duration;

  let from = $state(centred());
  let wave = $state<HTMLDivElement>();
  let strip = $state<HTMLDivElement>();
  let drag = $state<{ part: Part; offset: number } | null>(null);

  // svelte-ignore state_referenced_locally -- the source is fixed for this mount
  const whole = buildWaveform(source, BARS);
  // Drawn against the loudest part, so a quiet recording is not a flat line.
  const loudest = Math.max(0.01, ...whole);
  const peaks = $derived(long ? buildWaveform(source, BARS, from, from + span) : whole);
  const length = $derived(selection.endSeconds - selection.startSeconds);

  function centred(): number {
    const middle = (selection.startSeconds + selection.endSeconds) / 2;
    return Math.max(0, Math.min(middle - span / 2, duration - span));
  }

  const percent = (seconds: number) => ((seconds - from) / span) * 100;
  const wholePercent = (seconds: number) => (seconds / duration) * 100;

  function timeAt(clientX: number, box: HTMLElement | undefined, start: number, seconds: number): number {
    const rect = box?.getBoundingClientRect();
    if (!rect?.width) return start;
    return start + ((clientX - rect.left) / rect.width) * seconds;
  }

  function place(part: Part, seconds: number) {
    if (part === "start") onChange(moveStart(selection, seconds, maxClipSeconds));
    else if (part === "end") onChange(moveEnd(selection, seconds, duration, maxClipSeconds));
    else if (part === "clip") onChange(moveClip(selection, seconds, from, from + span));
    else onChange(moveClip(selection, seconds - length / 2, 0, duration));
  }

  function grab(event: PointerEvent, part?: Part) {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    onGrab();
    if (part === "overview") {
      drag = { part, offset: 0 };
      place(part, timeAt(event.clientX, strip, 0, duration));
      from = centred();
      return;
    }
    const at = timeAt(event.clientX, wave, from, span);
    if (part) {
      // Kept where it was taken hold of, so nothing jumps under the pointer.
      const edge = part === "end" ? selection.endSeconds : selection.startSeconds;
      drag = { part, offset: edge - at };
      if (part !== "clip") target.focus({ preventScroll: true });
      return;
    }
    // Beside the clip: the nearer end comes to the pointer.
    const nearer = at < selection.startSeconds ? "start" : "end";
    drag = { part: nearer, offset: 0 };
    place(nearer, Math.max(from, Math.min(from + span, at)));
  }

  function move(event: PointerEvent) {
    if (!drag) return;
    if (drag.part === "overview") {
      place("overview", timeAt(event.clientX, strip, 0, duration));
      from = centred();
    } else {
      // Held to the stretch on screen only here, with the offset counted in:
      // before it, a handle taken by its outer side stopped short of the edge.
      const at = timeAt(event.clientX, wave, from, span) + drag.offset;
      place(drag.part, Math.max(from, Math.min(from + span, at)));
    }
  }

  function release() {
    if (!drag) return;
    drag = null;
    onRelease();
  }

  function key(event: KeyboardEvent, part: "start" | "end" | "overview") {
    const step = part === "overview" ? 1 : event.shiftKey ? KEY_STEP_BIG : KEY_STEP;
    const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    const at = part === "end" ? selection.endSeconds : selection.startSeconds;
    place(part, at + direction * step + (part === "overview" ? length / 2 : 0));
    if (selection.startSeconds < from || selection.endSeconds > from + span || part === "overview") from = centred();
  }

  function clock(seconds: number): string {
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${(seconds - minutes * 60).toFixed(2).padStart(5, "0")}`;
  }
</script>

<div class="space-y-2">
  {#if long}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -- a slider -->
    <div
      bind:this={strip}
      class="relative mx-3 flex h-7 cursor-pointer touch-none items-center gap-px overflow-hidden rounded bg-muted/30 focus-visible:outline-2 focus-visible:outline-primary"
      role="slider"
      tabindex="0"
      aria-label="Place in the whole sound"
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuenow={selection.startSeconds}
      aria-valuetext={clock(selection.startSeconds)}
      onpointerdown={(e) => grab(e, "overview")}
      onpointermove={move}
      onpointerup={release}
      onpointercancel={release}
      onkeydown={(e) => key(e, "overview")}
    >
      {#each whole as peak, i (i)}
        <div class="min-w-0 flex-1 rounded-full bg-muted-foreground/50" style:height="{Math.max(6, (peak / loudest) * 85)}%"></div>
      {/each}
      <div
        class="pointer-events-none absolute inset-y-0 min-w-1 rounded border border-primary bg-primary/25"
        style:left="{wholePercent(from)}%"
        style:width="{wholePercent(span)}%"
      ></div>
    </div>
  {/if}

  <!-- The handles sit outside the clip, in this padding at the very ends. -->
  <div class="rounded bg-muted/30 px-3">
    <!-- svelte-ignore a11y_no_static_element_interactions -- the handles are the controls; this is a shortcut to them -->
    <div
      bind:this={wave}
      class="relative h-24 cursor-pointer touch-none select-none"
      data-trimmer
      onpointerdown={(e) => grab(e)}
      onpointermove={move}
      onpointerup={release}
      onpointercancel={release}
    >
      <div class="pointer-events-none flex h-full items-center gap-px">
        {#each peaks as peak, i (i)}
          {@const time = from + ((i + 0.5) / BARS) * span}
          <div
            class="min-w-0 flex-1 rounded-full {time >= selection.startSeconds && time <= selection.endSeconds
              ? 'bg-primary'
              : 'bg-muted-foreground/35'}"
            style:height="{Math.max(3, (peak / loudest) * 85)}%"
          ></div>
        {/each}
      </div>

      <!-- svelte-ignore a11y_no_static_element_interactions -- as above -->
      <div
        class="absolute inset-y-0 border-y-2 border-primary bg-primary/10 {drag?.part === 'clip' ? 'cursor-grabbing' : 'cursor-grab'}"
        style:left="{percent(selection.startSeconds)}%"
        style:width="{(length / span) * 100}%"
        onpointerdown={(e) => grab(e, "clip")}
      ></div>

      {#each ["start", "end"] as const as part (part)}
        {@const at = part === "start" ? selection.startSeconds : selection.endSeconds}
        <!-- Wider to the touch than it looks: the space beside it takes the press too. -->
        <div
          class="absolute inset-y-0 z-10 flex w-6 cursor-ew-resize touch-none focus-visible:outline-none group {part === 'start'
            ? '-translate-x-full justify-end'
            : 'justify-start'}"
          style:left="{percent(at)}%"
          role="slider"
          tabindex="0"
          aria-label={part === "start" ? "Clip start" : "Clip end"}
          aria-valuemin={0}
          aria-valuemax={duration}
          aria-valuenow={at}
          aria-valuetext={clock(at)}
          onpointerdown={(e) => grab(e, part)}
          onkeydown={(e) => key(e, part)}
        >
          <div
            class="flex h-full w-3 items-center justify-center bg-primary group-focus-visible:outline-2 group-focus-visible:outline-foreground {part ===
            'start'
              ? 'rounded-l'
              : 'rounded-r'}"
          >
            <div class="h-5 w-0.5 rounded-full bg-primary-foreground/70"></div>
          </div>
        </div>
      {/each}

      {#if playhead !== null}
        <div class="pointer-events-none absolute inset-y-0 z-20 w-0.5 -translate-x-1/2 bg-foreground" style:left="{percent(playhead)}%"></div>
      {/if}
    </div>
  </div>

  <div class="flex justify-between gap-2 font-mono text-[11px] text-muted-foreground">
    <span>{clock(selection.startSeconds)} – {clock(selection.endSeconds)}</span>
    <span><span class="text-foreground">{length.toFixed(2)}s</span> of {clock(duration)}</span>
  </div>
</div>

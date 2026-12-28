<script lang="ts">
  import { onDestroy } from "svelte";
  import { renderClip, type CropSelection } from "./crop";
  import { CropPreviewPlayer, type PreviewState } from "./preview";
  import WaveformTrimmer from "./WaveformTrimmer.svelte";
  import EmojiPickerPopup from "$lib/components/EmojiPickerPopup.svelte";

  export interface EditedSound {
    name: string;
    volume: number;
    emoji: string;
    /** Only when the clip itself changed, or is new. */
    clip: { blob: Blob; durationMs: number; selection: CropSelection } | null;
  }

  interface Props {
    /** One editor for a new sound and a saved one. */
    title: string;
    hint?: string;
    saveLabel: string;
    source: AudioBuffer;
    initial: { name: string; volume: number; emoji: string; selection: CropSelection };
    /** The clip already saved, reused while the selection is left alone. */
    savedClip?: Blob;
    maxClipSeconds: number;
    onSave: (sound: EditedSound) => Promise<void>;
    onCancel: () => void;
  }

  let { title, hint, saveLabel, source, initial, savedClip, maxClipSeconds, onSave, onCancel }: Props = $props();
  // svelte-ignore state_referenced_locally -- another sound remounts the editor
  let { name, volume, emoji, selection } = $state({ ...initial });
  let error = $state("");
  let saving = $state(false);
  let emojiPickerOpen = $state(false);
  let emojiAnchor = $state<DOMRect | null>(null);
  let previewState = $state<PreviewState>("idle");
  let playhead = $state<number | null>(null);
  let resumeAfterDrag = false;
  const preview = new CropPreviewPlayer(undefined, undefined, undefined, (state) => { previewState = state; });
  const validName = $derived([...name.trim()].length >= 1 && [...name.trim()].length <= 32);
  const moved = $derived(
    selection.startSeconds !== initial.selection.startSeconds || selection.endSeconds !== initial.selection.endSeconds,
  );

  onDestroy(() => preview.dispose());

  $effect(() => {
    if (previewState !== "playing") return;
    let frame = 0;
    const follow = () => {
      playhead = Math.min(selection.endSeconds, selection.startSeconds + preview.position());
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    return () => {
      cancelAnimationFrame(frame);
      playhead = null;
    };
  });

  function clip(): { blob: Blob; durationMs: number } | null {
    return savedClip && !moved ? null : renderClip(source, selection, maxClipSeconds);
  }

  async function startPreview() {
    error = "";
    try {
      const blob = clip()?.blob ?? savedClip;
      if (blob) await preview.play(blob, 0.8 * volume);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Preview playback was blocked";
    }
  }

  function togglePreview() {
    if (previewState === "idle") void startPreview();
    else preview.stop();
  }

  async function save() {
    if (!validName || saving) return;
    saving = true;
    error = "";
    try {
      const cut = clip();
      preview.stop();
      await onSave({ name: name.trim(), volume, emoji, clip: cut && { ...cut, selection: $state.snapshot(selection) } });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "The sound could not be saved";
    } finally {
      saving = false;
    }
  }
</script>

<div class="space-y-3 rounded-md border border-border bg-background/60 p-3">
  <div>
    <p class="text-sm font-semibold">{title}</p>
    {#if hint}<p class="text-[11px] text-muted-foreground">{hint}</p>{/if}
  </div>

  <WaveformTrimmer
    {source}
    {selection}
    {maxClipSeconds}
    {playhead}
    onChange={(next) => {
      // By keyboard nothing was grabbed first, and the old clip would play on.
      if (previewState !== "idle") preview.stop();
      selection = next;
    }}
    onGrab={() => {
      resumeAfterDrag = previewState !== "idle";
      preview.stop();
    }}
    onRelease={() => {
      if (resumeAfterDrag) void startPreview();
      resumeAfterDrag = false;
    }}
  />

  <div class="flex items-end gap-2">
    <label class="block min-w-0 flex-1 space-y-1 text-xs">
      <span class="block">Name</span>
      <input class="h-8 w-full rounded-md border border-input bg-background px-2" maxlength="32" bind:value={name} aria-invalid={!validName} />
    </label>
    <div class="space-y-1 text-xs">
      <span class="block">Emoji</span>
      <button
        type="button"
        class="flex h-8 w-10 cursor-pointer items-center justify-center rounded-md border border-input bg-background text-base"
        aria-label="Pick an emoji for this sound"
        onclick={(e) => {
          emojiAnchor = e.currentTarget.getBoundingClientRect();
          emojiPickerOpen = !emojiPickerOpen;
        }}
      >{emoji}</button>
    </div>
  </div>
  <EmojiPickerPopup
    open={emojiPickerOpen}
    anchor={emojiAnchor}
    onSelect={(picked) => { emoji = picked; emojiPickerOpen = false; }}
    onClose={() => { emojiPickerOpen = false; }}
  />
  <label class="block space-y-1 text-xs">
    <span>Volume: {Math.round(volume * 100)}%</span>
    <input
      class="w-full cursor-pointer accent-primary"
      type="range"
      min="0"
      max="1"
      step="0.01"
      value={volume}
      oninput={(event) => {
        volume = +event.currentTarget.value;
        preview.setVolume(0.8 * volume);
      }}
    />
  </label>
  {#if !validName}<p class="text-xs text-destructive">Use a name from 1 to 32 characters.</p>{/if}
  {#if error}<p class="text-xs text-destructive" role="alert">{error}</p>{/if}

  <div class="flex flex-wrap justify-end gap-2">
    <button type="button" class="cursor-pointer rounded-md border px-3 py-1.5 text-xs" onclick={onCancel}>Cancel</button>
    <button type="button" class="cursor-pointer rounded-md border px-3 py-1.5 text-xs" onclick={togglePreview}>
      {previewState === "idle" ? "Preview" : "Stop preview"}
    </button>
    <button type="button" class="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-50" disabled={!validName || saving} onclick={save}>
      {saving ? "Saving..." : saveLabel}
    </button>
  </div>
</div>

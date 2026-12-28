<script lang="ts" module>
  /** Runs of the command already acted on. */
  const handled = new Set<string>();
</script>

<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import { Pencil, Trash2 } from "@lucide/svelte";
  import type { HostApi, LocalCardProps } from "$lib/plugins/api";
  import { Tip } from "$lib/plugins/ui";
  import { clampSelection, MIN_CLIP_SECONDS, renderClip, type CropSelection } from "./crop";
  import { MAX_IMPORT_BYTES, MAX_SOURCE_SECONDS, validateMp3File } from "./import";
  import { clipName, downloadSound, siteName, type SoundLink } from "./links";
  import SoundEditor, { type EditedSound } from "./SoundEditor.svelte";
  import {
    DEFAULT_SOUND_VOLUME,
    deleteSound,
    freeSlot,
    listSounds,
    MAX_STORED_SOUND_SECONDS,
    onLibraryChange,
    putSound,
    updateSound,
    type SoundRecord,
  } from "./storage";
  import { soundGlyph } from "./glyph";

  const DEFAULT_EMOJI = "\u{1F50A}";

  /** What the editor is open on. */
  interface Editing {
    slot: number;
    /** The saved sound, or null for one being added. */
    sound: SoundRecord | null;
    source: Blob;
    buffer: AudioBuffer;
    name: string;
    selection: CropSelection;
  }

  let { host, localCard }: { host: HostApi; localCard?: LocalCardProps["localCard"] } = $props();
  // svelte-ignore state_referenced_locally -- one host is fixed for this mount
  const ownerDid = host.selfDid();
  let sounds = $state<SoundRecord[]>([]);
  let loading = $state(true);
  /** What is being fetched or decoded, in words, or "". */
  let busy = $state("");
  let notice = $state("");
  let error = $state("");
  let targetSlot = $state<number | null>(null);
  let editing = $state.raw<Editing | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);
  let activeSlot = $state<number | null>(null);
  let activePlayback = $state<string | null>(null);
  let deleteTarget = $state<SoundRecord | null>(null);
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let importGeneration = 0;
  let unsubscribe = () => {};

  function hostClipSeconds() {
    const seconds = host.callAudio.maxDurationMs / 1000;
    return Number.isFinite(seconds) && seconds >= MIN_CLIP_SECONDS ? seconds : 5;
  }

  const bySlot = $derived(new Map(sounds.map((sound) => [sound.slot, sound])));
  const blocked = $derived(host.callAudio.blockedReason());
  const maxClipSeconds = $derived(Math.max(
    MIN_CLIP_SECONDS,
    Math.min(MAX_STORED_SOUND_SECONDS, hostClipSeconds()),
  ));
  const importLimitMiB = MAX_IMPORT_BYTES / (1024 * 1024);
  const importLimitMinutes = MAX_SOURCE_SECONDS / 60;

  async function reload() {
    if (!ownerDid) {
      loading = false;
      error = "Unlock an identity to use the soundboard.";
      return;
    }
    try {
      sounds = await listSounds(ownerDid);
      error = "";
    } catch {
      error = "Local sound storage is unavailable in this browser.";
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void reload();
    unsubscribe = onLibraryChange(() => void reload());
  });
  onDestroy(() => {
    importGeneration++;
    unsubscribe();
    if (activeTimer) clearTimeout(activeTimer);
    host.callAudio.stop(activePlayback ?? undefined);
  });

  async function decode<T>(read: (context: AudioContext) => Promise<T>): Promise<T> {
    const context = new AudioContext();
    try {
      return await read(context);
    } finally {
      await context.close().catch(() => {});
    }
  }

  const openMp3 = (file: File) =>
    decode((context) => validateMp3File(file, (bytes) => context.decodeAudioData(bytes)));

  /** One job at a time; a later one, or the card closing, drops this one's result. */
  async function run(label: string, fallback: string, job: (current: () => boolean) => Promise<void>) {
    const generation = ++importGeneration;
    busy = label;
    error = "";
    notice = "";
    try {
      await job(() => generation === importGeneration);
    } catch (cause) {
      if (generation === importGeneration) error = cause instanceof Error ? cause.message : fallback;
    } finally {
      if (generation === importGeneration) busy = "";
    }
  }

  const firstClip = (buffer: AudioBuffer): CropSelection =>
    clampSelection({ startSeconds: 0, endSeconds: Math.min(maxClipSeconds, buffer.duration) }, buffer.duration, maxClipSeconds);

  function choose(slot: number) {
    if (busy || sounds.length >= 9 || !ownerDid) return;
    targetSlot = slot;
    fileInput?.click();
  }

  async function selected(file: File | undefined) {
    const slot = targetSlot;
    if (fileInput) fileInput.value = "";
    if (!file || slot === null) return;
    await run("Opening audio…", "The MP3 could not be opened", async (current) => {
      const { buffer } = await openMp3(file);
      if (!current()) return;
      editing = {
        slot,
        sound: null,
        source: file,
        buffer,
        name: clipName(file.name.replace(/\.mp3$/i, "")),
        selection: firstClip(buffer),
      };
    });
  }

  /** Straight onto the board when it fits, into the editor when it has to be cut first. */
  async function importLink(link: SoundLink) {
    if (!ownerDid) return;
    if (editing) {
      host.showError("Finish or cancel the sound you are editing, then run the command again.");
      return;
    }
    deleteTarget = null;
    await run(`Downloading from ${siteName(link)}…`, "The sound could not be downloaded", async (current) => {
      const slot = freeSlot(await listSounds(ownerDid));
      if (slot === null) throw new Error("Your soundboard is full. Delete a sound, then run the command again");
      const { file, name } = await downloadSound(link);
      const { buffer } = await openMp3(file);
      if (!current()) return;
      const selection = firstClip(buffer);
      if (buffer.duration > maxClipSeconds) {
        editing = { slot, sound: null, source: file, buffer, name, selection };
        return;
      }
      await add(slot, file, {
        name,
        volume: DEFAULT_SOUND_VOLUME,
        emoji: DEFAULT_EMOJI,
        clip: { ...renderClip(buffer, selection, maxClipSeconds), selection },
      });
      if (current()) notice = `Added “${name}”.`;
    });
  }

  // Once per run of the command: the card is drawn again, with the same data,
  // whenever the room is left and opened.
  $effect(() => {
    const data = localCard?.data as { link?: SoundLink; id?: string } | undefined;
    if (!data?.link || !data.id || handled.has(data.id)) return;
    handled.add(data.id);
    const { link } = data;
    untrack(() => void importLink(link));
  });

  async function add(slot: number, source: Blob, { name, volume, emoji, clip }: EditedSound) {
    if (!clip) return;
    await putSound({
      ownerDid,
      slot,
      id: crypto.randomUUID(),
      name,
      blob: clip.blob,
      durationMs: clip.durationMs,
      volume,
      emoji,
      source,
      cropStart: clip.selection.startSeconds,
      cropEnd: clip.selection.endSeconds,
      createdAt: Date.now(),
      schemaVersion: 1,
    });
  }

  async function play(sound: SoundRecord) {
    error = "";
    if (blocked) return;
    try {
      if (activeTimer) clearTimeout(activeTimer);
      host.callAudio.stop(activePlayback ?? undefined);
      const playback = await host.callAudio.play(sound.blob, { volume: sound.volume });
      activeSlot = sound.slot;
      activePlayback = playback.id;
      activeTimer = setTimeout(() => {
        if (activePlayback !== playback.id) return;
        activeSlot = null;
        activePlayback = null;
      }, playback.durationMs + 100);
    } catch (cause) {
      activeSlot = null;
      activePlayback = null;
      error = cause instanceof Error ? cause.message : "The sound could not be played";
    }
  }

  function remove(sound: SoundRecord) {
    notice = "";
    deleteTarget = sound;
  }

  async function confirmRemove() {
    if (!deleteTarget) return;
    const sound = deleteTarget;
    deleteTarget = null;
    try {
      if (activeSlot === sound.slot) host.callAudio.stop(activePlayback ?? undefined);
      await deleteSound(ownerDid, sound.slot);
    } catch {
      error = "The sound could not be deleted from local storage.";
    }
  }

  async function beginEdit(sound: SoundRecord) {
    if (busy) return;
    await run("Opening audio…", "The sound could not be opened", async (current) => {
      // One saved before its source was kept has only the clip itself to cut.
      const source = sound.source ?? sound.blob;
      const buffer = await decode(async (context) => context.decodeAudioData(await source.arrayBuffer()));
      if (!current()) return;
      const selection = clampSelection(
        sound.source
          ? { startSeconds: sound.cropStart ?? 0, endSeconds: sound.cropEnd ?? buffer.duration }
          : { startSeconds: 0, endSeconds: buffer.duration },
        buffer.duration,
        maxClipSeconds,
      );
      editing = { slot: sound.slot, sound, source, buffer, name: sound.name, selection };
    });
  }

  async function saveEditor(changes: EditedSound) {
    if (!editing) return;
    const { slot, sound, source } = editing;
    if (sound) {
      await updateSound(ownerDid, slot, {
        name: changes.name,
        volume: changes.volume,
        // Left alone, a sound without one goes on showing its first letter.
        emoji: changes.emoji === soundGlyph(sound) ? undefined : changes.emoji,
        clip: changes.clip
          ? {
              blob: changes.clip.blob,
              durationMs: changes.clip.durationMs,
              source,
              cropStart: changes.clip.selection.startSeconds,
              cropEnd: changes.clip.selection.endSeconds,
            }
          : undefined,
      });
    } else {
      await add(slot, source, changes);
    }
    editing = null;
  }
</script>

<input class="hidden" bind:this={fileInput} type="file" accept=".mp3,audio/mpeg,audio/mp3" onchange={(e) => void selected(e.currentTarget.files?.[0])} />

{#if editing}
  {#key editing}
    <SoundEditor
      title={editing.sound ? "Edit sound" : "New sound"}
      hint={editing.sound && !editing.sound.source
        ? "Only the saved part is here to trim. Add the MP3 again to get the rest."
        : "Drag the ends to trim, or the middle to move the clip."}
      saveLabel={editing.sound ? "Save changes" : "Save sound"}
      source={editing.buffer}
      initial={{
        name: editing.name,
        volume: editing.sound?.volume ?? DEFAULT_SOUND_VOLUME,
        emoji: editing.sound ? soundGlyph(editing.sound) : DEFAULT_EMOJI,
        selection: editing.selection,
      }}
      savedClip={editing.sound?.blob}
      {maxClipSeconds}
      onSave={saveEditor}
      onCancel={() => { editing = null; }}
    />
  {/key}
{:else}
  <div class="space-y-3">
    <div class="flex items-start justify-between gap-3">
      <div>
        <p class="text-sm font-semibold">Your sounds</p>
        <p class="text-[11px] text-muted-foreground">
          Private to this identity and device. MP3 up to {importLimitMiB} MiB / {importLimitMinutes} min;
          clips up to {maxClipSeconds}s. Or type /soundboard and a MyInstants or Tuna link.
        </p>
      </div>
      <span class="font-mono text-xs text-muted-foreground">{sounds.length}/9</span>
    </div>

    {#if blocked === "not-in-call"}<p class="text-xs text-muted-foreground">Join the call to play. You can still manage sounds.</p>{/if}
    {#if blocked === "deafened"}<p class="text-xs text-muted-foreground">Undeafen to play.</p>{/if}
    {#if busy}<p class="text-xs text-muted-foreground" role="status">{busy}</p>{/if}
    {#if notice}<p class="text-xs text-primary" role="status">{notice}</p>{/if}
    {#if error}<p class="text-xs text-destructive" role="alert">{error}</p>{/if}

    {#if deleteTarget}
      <div class="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3" role="alertdialog" aria-modal="true" aria-labelledby="soundboard-delete-title">
        <p id="soundboard-delete-title" class="text-sm font-semibold">Delete “{deleteTarget.name}”?</p>
        <p class="text-xs text-muted-foreground">This removes the sound from this device. It cannot be undone.</p>
        <div class="flex justify-end gap-2">
          <button type="button" class="cursor-pointer rounded-md border px-3 py-1.5 text-xs" onclick={() => { deleteTarget = null; }}>Keep sound</button>
          <button type="button" class="cursor-pointer rounded-md bg-destructive px-3 py-1.5 text-xs text-destructive-foreground" onclick={() => void confirmRemove()}>Delete sound</button>
        </div>
      </div>
    {:else}
      <div class="grid grid-cols-3 gap-2" aria-label="Personal soundboard">
      {#each Array.from({ length: 9 }, (_, i) => i + 1) as slot (slot)}
        {@const sound = bySlot.get(slot)}
        {#if sound}
          <div class="group relative h-24 min-w-0 [@media(hover:none)]:h-28 overflow-hidden rounded-md border border-border bg-muted/25">
            <!-- Against the bottom: the space on top is the buttons', so they
                 never cover the emoji. -->
            <button
              type="button"
              class="flex size-full cursor-pointer flex-col items-center justify-end gap-0.5 px-2 pb-1.5 text-center transition {activeSlot === slot ? 'bg-primary/20' : 'hover:bg-muted/60'} disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!!blocked}
              aria-label={`Play ${sound.name}`}
              onclick={() => void play(sound)}
            >
              <span class="mb-1 text-xl leading-none">{soundGlyph(sound)}</span>
              <span class="w-full truncate text-xs font-semibold">{sound.name}</span>
              <span class="font-mono text-[10px] text-muted-foreground">{(sound.durationMs / 1000).toFixed(2)}s · {Math.round(sound.volume * 100)}%</span>
            </button>
            <!-- Like the buttons on a file about to be sent. Where nothing
                 hovers they are always shown. -->
            <div
              class="absolute right-1 top-1 flex overflow-hidden rounded-md border border-border bg-background opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
            >
              <Tip text="Edit">
                {#snippet children(props)}
                  <button
                    {...props}
                    type="button"
                    class="inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground [@media(hover:none)]:size-7"
                    aria-label={`Edit ${sound.name}`}
                    onclick={() => void beginEdit(sound)}
                  >
                    <Pencil class="size-3.5" />
                  </button>
                {/snippet}
              </Tip>
              <Tip text="Delete">
                {#snippet children(props)}
                  <button
                    {...props}
                    type="button"
                    class="inline-flex size-6 cursor-pointer items-center justify-center text-muted-foreground hover:bg-destructive/10 hover:text-destructive [@media(hover:none)]:size-7"
                    aria-label={`Delete ${sound.name}`}
                    onclick={() => remove(sound)}
                  >
                    <Trash2 class="size-3.5" />
                  </button>
                {/snippet}
              </Tip>
            </div>
          </div>
        {:else}
          <button
            type="button"
            class="h-24 min-w-0 cursor-pointer [@media(hover:none)]:h-28 rounded-md border border-dashed border-border text-xl text-muted-foreground hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
            disabled={loading || !!busy || sounds.length >= 9 || !ownerDid}
            aria-label={`Add sound to slot ${slot}`}
            onclick={() => choose(slot)}
          >+</button>
        {/if}
      {/each}
      </div>
      {#if sounds.length >= 9}<p class="text-center text-xs text-muted-foreground">Delete one sound before adding another.</p>{/if}
    {/if}

  </div>
{/if}

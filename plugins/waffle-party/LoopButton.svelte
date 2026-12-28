<script module lang="ts">
  export type LoopMode = "off" | "track" | "queue";

  export function loopLabelFor(mode: LoopMode): string {
    return mode === "off"
      ? "Loop Off"
      : mode === "track"
        ? "Loop Track"
        : "Loop Queue";
  }

  /** The party's small icon buttons, one size and shape. */
  export const tool =
    "flex h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center rounded-md px-2 transition-colors disabled:opacity-60";
  export const toolOff = "text-muted-foreground hover:bg-muted hover:text-foreground";
  export const toolOn = "bg-primary/10 text-primary hover:bg-primary/20";
</script>

<script lang="ts">
  import { Repeat, Repeat1 } from "@lucide/svelte";
  import { Tip } from "$lib/plugins/ui";

  interface Props {
    mode: LoopMode;
    disabled?: boolean;
    onclick: () => void;
  }

  let { mode, disabled = false, onclick }: Props = $props();
  const label = $derived(loopLabelFor(mode));
</script>

<Tip text={label}>
  {#snippet children(props)}
    <button
      {...props}
      class="{tool} {mode === 'off' ? toolOff : toolOn}"
      {disabled}
      {onclick}
      aria-label={label}
    >
      {#if mode === "track"}<Repeat1 class="size-4" />{:else}<Repeat
          class="size-4"
        />{/if}
    </button>
  {/snippet}
</Tip>

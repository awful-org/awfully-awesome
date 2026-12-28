<script lang="ts">
  import { untrack } from "svelte";
  import { LoaderCircle, Users, X } from "@lucide/svelte";
  import type { Message } from "$lib/transport/transport.svelte";
  import type { HostApi } from "$lib/plugins/api";
  import { Tip } from "$lib/plugins/ui";
  import {
    appidsOf,
    commonGames,
    isComplete,
    reelGames,
    sampleGames,
    sampleSpinPool,
    spinPool,
    type RouletteState,
  } from "./logic";
  import { chunkAppids, fetchOwnedGames, headerUrl, resolveSteamId } from "./steam-api";
  import { games, wantGames } from "./games.svelte";

  interface Props {
    card: Message;
    cardState: unknown;
    host: HostApi;
  }

  let { card, cardState, host }: Props = $props();
  // Not `state`: a local by that name makes the compiler read every
  // `$state(...)` below as a store subscription to it, and the card fails
  // to compile under svelte-check.
  const roulette = $derived(cardState as RouletteState);

  let profileInput = $state("");
  let linking = $state(false);
  let spinningSend = $state(false);
  let error = $state<string | null>(null);
  /** appid -> name, from libraries fetched on THIS device. Every common game
   *  is in your own library by definition, so this names them even where the
   *  lookup in games.svelte.ts cannot. */
  let names = $state<Record<string, string>>({});

  const NAMES_KEY = "steam-names";
  $effect(() => {
    void host.storage.get(NAMES_KEY).then((v) => {
      if (v && typeof v === "object") names = { ...(v as Record<string, string>), ...names };
    });
  });

  const common = $derived(commonGames(roulette));
  let multiplayerOnly = $state(true);

  // Names, pictures and multiplayer for the games you share. Everyone looks
  // them up, linked or not: whoever only watches still sees the games.
  $effect(() => {
    const ids =
      roulette.winnerAppid !== null && !common.length ? [roulette.winnerAppid] : common;
    if (ids.length) untrack(() => void wantGames(host, ids));
  });

  const isMultiplayer = (appid: number) => games.info[String(appid)]?.multiplayer;
  const pool = $derived(spinPool(common, multiplayerOnly, isMultiplayer));
  const multiplayerCount = $derived(common.filter((id) => isMultiplayer(id)).length);
  /** The filter is on, everything is looked up, and it matched nothing. */
  const noneMultiplayer = $derived(
    multiplayerOnly && common.every((id) => isMultiplayer(id) === false)
  );
  const members = $derived(
    [...roulette.libraries].map(([did, lib]) => ({
      did,
      name: lib.name,
      count: isComplete(lib) ? appidsOf(lib).size : null,
    }))
  );
  const linkedCount = $derived(members.filter((m) => m.count !== null).length);
  const selfDid = $derived(host.selfDid());
  const iLinked = $derived(roulette.libraries.has(selfDid));

  // The reel rolls over the pool the spin ACTUALLY drew from, onto the
  // already decided winner.
  let rolling = $state(false);
  let sawUnspun = false;
  $effect(() => {
    if (!roulette.spun || roulette.winnerAppid === null) {
      sawUnspun = true;
      rolling = false;
      return;
    }
    // Only for who was here to see it spin: a card opened later shows the
    // winner straight away.
    if (!sawUnspun) return;
    sawUnspun = false;
    rolling =
      roulette.pool.length > 1 && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  async function link() {
    if (linking || !profileInput.trim()) return;
    linking = true;
    error = null;
    try {
      const steamId = await resolveSteamId(profileInput.trim());
      const games = await fetchOwnedGames(steamId);
      const nameMap: Record<string, string> = { ...names };
      for (const g of games) nameMap[String(g.appid)] = g.name;
      names = nameMap;
      void host.storage.set(NAMES_KEY, nameMap);
      const chunks = chunkAppids(games);
      for (let i = 0; i < chunks.length; i++) {
        await host.sendUpdate(card.id, {
          action: "library",
          steamId,
          part: i + 1,
          of: chunks.length,
          appids: chunks[i],
        });
      }
      profileInput = "";
    } catch (err) {
      error =
        err instanceof Error && err.message === "unconfigured"
          ? "This instance is not set up for Steam (needs PLUGIN_PROXY_HOSTS + PLUGIN_PROXY_SECRETS)"
          : err instanceof Error
            ? err.message
            : "Something went wrong";
    } finally {
      linking = false;
    }
  }

  let spinError = $state<string | null>(null);
  async function spin() {
    if (spinningSend || roulette.spun || common.length === 0) return;
    spinningSend = true;
    spinError = null;
    try {
      // Only a real subset rides the wire: the reducer's no-pool fallback IS
      // the full common set, and a big shared library serialized into the
      // update blows the host's 4KB cap. A too-big subset is thinned with
      // sampleSpinPool - every client folds the pool that was SENT, so a
      // sender-side sample stays deterministic.
      await host.sendUpdate(
        card.id,
        pool.length < common.length
          ? { action: "spin", pool: sampleSpinPool(pool) }
          : { action: "spin" }
      );
    } catch (err) {
      console.error("[steam-roulette] spin failed:", err);
      spinError = "Spin failed to send - try again.";
    } finally {
      spinningSend = false;
    }
  }

  async function unlink() {
    try {
      await host.sendUpdate(card.id, { action: "unlink" });
    } catch (err) {
      console.error("[steam-roulette] unlink failed:", err);
      host.showError?.("Your library is still linked. Try again.");
    }
  }

  let respinSend = $state(false);
  async function respin() {
    if (respinSend || !roulette.spun) return;
    respinSend = true;
    try {
      await host.sendUpdate(card.id, { action: "respin" });
    } catch (err) {
      console.error("[steam-roulette] respin failed:", err);
      // Spin has a line on the card for this; a failed respin said nothing.
      if (typeof host.showError === "function") host.showError("The respin didn't go through. Try again.");
    } finally {
      respinSend = false;
    }
  }

  function nameFor(appid: number): string {
    return (
      games.info[String(appid)]?.name || names[String(appid)] || `Steam game ${appid}`
    );
  }
</script>

{#snippet cover(appid: number)}
  <!-- The name sits under the picture, for a game whose art will not load. -->
  <span class="relative block aspect-[460/215] w-full overflow-hidden bg-muted">
    <span
      class="absolute inset-0 grid place-items-center overflow-hidden p-1 text-center text-[10px] leading-tight text-muted-foreground"
      >{nameFor(appid)}</span
    >
    {#key games.info[String(appid)]?.art}
      <img
        src={headerUrl(appid, games.info[String(appid)])}
        alt=""
        class="absolute inset-0 size-full object-cover"
        onerror={(event) => ((event.currentTarget as HTMLImageElement).hidden = true)}
      />
    {/key}
  </span>
{/snippet}

<div
  class="w-full max-w-md space-y-2 rounded-lg border border-border bg-card p-3 text-card-foreground"
>
  <div class="min-w-0">
    {#if roulette.winnerAppid !== null && !rolling}
      <a
        href={`https://store.steampowered.com/app/${roulette.winnerAppid}`}
        target="_blank"
        rel="noopener noreferrer"
        class="block truncate text-sm font-semibold hover:underline"
        >{nameFor(roulette.winnerAppid)}</a
      >
      <p class="truncate text-xs text-muted-foreground">
        Picked from {roulette.potSize}
        {roulette.potSize === 1 ? "game" : "games"}, spun by {roulette.spinnerName}
      </p>
    {:else if rolling}
      <p class="truncate text-sm font-semibold">{roulette.spinnerName} is spinning…</p>
      <p class="text-xs text-muted-foreground">
        {roulette.potSize} games in the pot
      </p>
    {:else}
      <p class="text-sm font-semibold">
        {#if common.length}{common.length}
          {common.length === 1 ? "game" : "games"} you all own{:else if linkedCount >= 2}No
          games in common{:else}Pick a game you all own{/if}
      </p>
      <p class="text-xs text-muted-foreground">
        {#if common.length}{noneMultiplayer
            ? "None are multiplayer, so all of them are in the pot"
            : `${pool.length} in the pot`}{:else if linkedCount >= 2}Someone
          has to go shopping{:else if linkedCount === 1}One more library and you can spin{:else}Link
          two or more Steam libraries to start{/if}
      </p>
    {/if}
  </div>

  <!-- One frame for the pot, the reel and the winner, so a spin never moves
       the chat. Nine covers three by three are the same shape as one. -->
  {#if rolling && roulette.winnerAppid !== null}
    {@const reel = reelGames(roulette.pool, roulette.winnerAppid)}
    <div class="aspect-[460/215] overflow-hidden rounded-md bg-muted" aria-hidden="true">
      <div
        class="reel"
        style="--end: {(-100 * (reel.length - 1)) / reel.length}%"
        onanimationend={() => (rolling = false)}
      >
        {#each reel as appid, i (i)}{@render cover(appid)}{/each}
      </div>
    </div>
  {:else if roulette.winnerAppid !== null}
    <a
      href={`https://store.steampowered.com/app/${roulette.winnerAppid}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Open {nameFor(roulette.winnerAppid)} on Steam"
      class="block overflow-hidden rounded-md">{@render cover(roulette.winnerAppid)}</a
    >
  {:else if common.length}
    {@const side = pool.length >= 9 ? 3 : pool.length > 1 ? 2 : 1}
    <div
      class="grid aspect-[460/215] overflow-hidden rounded-md"
      style="grid-template-columns: repeat({side}, 1fr)"
      aria-hidden="true"
    >
      {#each sampleGames(pool, side * side) as appid, i (i)}{@render cover(appid)}{/each}
    </div>
  {/if}

  {#if members.length}
    <ul class="flex flex-wrap gap-1.5">
      {#each members as m (m.did)}
        <li
          class="flex h-7 max-w-full items-center gap-1.5 rounded-md bg-muted px-2 text-xs"
        >
          <span class="truncate">{m.name}</span>
          {#if m.count === null}
            <LoaderCircle
              class="size-3 shrink-0 animate-spin text-muted-foreground"
              aria-label="Linking"
            />
          {:else}
            <span class="shrink-0 tabular-nums text-muted-foreground"
              >{m.count} {m.count === 1 ? "game" : "games"}</span
            >
          {/if}
          {#if m.did === selfDid && !linking && !roulette.spun}
            <Tip text="Unlink your library">
              {#snippet children(props)}
                <button
                  type="button"
                  {...props}
                  onclick={unlink}
                  aria-label="Unlink your library"
                  class="-mr-1 shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:text-destructive"
                  ><X class="size-3.5" /></button
                >
              {/snippet}
            </Tip>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if !roulette.spun}
    {#if !iLinked}
      <form
        class="space-y-1"
        onsubmit={(event) => {
          event.preventDefault();
          void link();
        }}
      >
        <div class="flex gap-1.5">
          <input
            bind:value={profileInput}
            disabled={linking}
            placeholder="Your Steam profile link"
            aria-label="Your Steam profile link"
            class="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
          />
          <button
            class="h-8 shrink-0 cursor-pointer rounded-md px-3 text-xs disabled:opacity-60 {common.length
              ? 'bg-muted hover:bg-muted/70'
              : 'bg-primary font-medium text-primary-foreground hover:bg-primary/90'}"
            disabled={linking}>{linking ? "Linking…" : "Link"}</button
          >
        </div>
        {#if error}
          <p class="text-xs text-destructive">{error}</p>
        {:else}
          <p class="text-[11px] text-muted-foreground">
            <a
              href="https://steamcommunity.com/my"
              target="_blank"
              rel="noopener noreferrer"
              class="text-primary hover:underline">Open your profile</a
            > and copy its address. Game details must be public.
          </p>
        {/if}
      </form>
    {/if}

    {#if common.length}
      <div class="flex items-center gap-1.5">
        <Tip text={multiplayerOnly ? "Spin over every shared game" : "Only multiplayer games"}>
          {#snippet children(props)}
            <button
              type="button"
              {...props}
              onclick={() => (multiplayerOnly = !multiplayerOnly)}
              aria-pressed={multiplayerOnly}
              class="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors {multiplayerOnly
                ? 'bg-primary/10 text-primary hover:bg-primary/20'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'}"
              ><Users class="size-4" />Multiplayer
              <span class="tabular-nums opacity-70">{multiplayerCount}</span></button
            >
          {/snippet}
        </Tip>
        <button
          type="button"
          class="h-8 flex-1 cursor-pointer rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-60"
          disabled={spinningSend || (multiplayerOnly && games.busy)}
          onclick={spin}
          >{multiplayerOnly && games.busy ? "Checking games…" : "Spin"}</button
        >
      </div>
    {/if}
    {#if spinError}<p class="text-xs text-destructive">{spinError}</p>{/if}
  {:else}
    <button
      type="button"
      class="h-8 w-full cursor-pointer rounded-md bg-muted px-3 text-xs hover:bg-muted/70 disabled:opacity-60"
      onclick={respin}
      disabled={rolling || respinSend}>Spin again</button
    >
  {/if}
</div>

<style>
  /* Fast off the mark, then slower and slower onto the last cover. */
  .reel {
    animation: roll 3.5s cubic-bezier(0.1, 0.7, 0.1, 1) both;
  }
  @keyframes roll {
    to {
      transform: translateY(var(--end));
    }
  }
</style>

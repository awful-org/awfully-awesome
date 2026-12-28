/**
 * Who is still in a party. Both the chat card and the call tile run this:
 * the card alone did, and in a call it is often not on screen, so a host who
 * left was noticed by nobody and the party's tile stayed for good.
 */
import type { HostApi } from "$lib/plugins/api";

/** The part of a party's state this needs. */
export interface Party {
  ownerDid: string;
  closed: boolean;
  members: ReadonlyMap<string, string>;
}

/** Joining a call can drop a peer for a moment; only someone still gone after
 *  this long has left. */
export const DEPARTURE_GRACE_MS = 15_000;
const CHECK_MS = 5_000;

/** How many surfaces of each party are mounted on this page, by card id. */
const surfaces = new Map<string, number>();

export function isPartyOnScreen(cardId: string): boolean {
  return surfaces.has(cardId);
}

/** What closing the page means for the party, if anything. */
export function unloadAction(party: Party, selfDid: string): { action: "leave" } | null {
  if (party.closed || !party.members.has(selfDid)) return null;
  // The host may only be refreshing: the members see whether they return.
  return selfDid === party.ownerDid ? null : { action: "leave" };
}

/**
 * The host joined a call holding a party nobody is in: one they walked away
 * from in an earlier visit, with no one left to close it. Its tile would come
 * back with them every time.
 */
export function isAbandoned(
  cardId: string,
  party: Party,
  host: Pick<HostApi, "selfDid" | "peers">
): boolean {
  const self = host.selfDid();
  if (party.closed || party.ownerDid !== self || isPartyOnScreen(cardId)) return false;
  return !host.peers().some(({ did }) => did !== self && party.members.has(did));
}

export function watchParty(options: {
  host: Pick<HostApi, "peers" | "onPeerDisconnect" | "onBeforeDisconnect" | "sendUpdateImmediately">;
  cardId: string;
  selfDid: () => string;
  party: () => Party;
  send: (data: unknown) => void;
}): () => void {
  const { host, cardId, selfDid, party, send } = options;
  const gone = new Map<string, ReturnType<typeof setTimeout>>();
  surfaces.set(cardId, (surfaces.get(cardId) ?? 0) + 1);

  const online = () => new Set([selfDid(), ...host.peers().map((p) => p.did)]);

  /** The host looks after the members, and the members after the host. */
  function isMine(did: string): boolean {
    const { ownerDid, closed, members } = party();
    const self = selfDid();
    if (closed || did === self || !members.has(self) || !members.has(did)) return false;
    return self === ownerDid || did === ownerDid;
  }

  function suspect(did: string): void {
    if (gone.has(did) || !isMine(did)) return;
    gone.set(
      did,
      setTimeout(() => {
        gone.delete(did);
        const here = online();
        if (here.has(did) || !isMine(did)) return;
        const { ownerDid, members } = party();
        if (did !== ownerDid) return send({ action: "prune", did });
        // Not one of the other members in sight either: it is this
        // connection that is down, not the host's.
        const others = [...members.keys()].filter((m) => m !== ownerDid && m !== selfDid());
        if (others.length && !others.some((m) => here.has(m))) return;
        send({ action: "host-left" });
      }, DEPARTURE_GRACE_MS)
    );
  }

  const offDisconnect = host.onPeerDisconnect(({ did }) => suspect(did));
  // Also catches whoever was gone before this surface was on screen.
  const check = setInterval(() => {
    const here = online();
    for (const [did, timer] of gone) {
      if (!here.has(did)) continue;
      clearTimeout(timer);
      gone.delete(did);
    }
    for (const did of party().members.keys()) if (!here.has(did)) suspect(did);
  }, CHECK_MS);
  const offUnload = host.onBeforeDisconnect(() => {
    const action = unloadAction(party(), selfDid());
    if (action) host.sendUpdateImmediately(cardId, action);
  });

  return () => {
    clearInterval(check);
    for (const timer of gone.values()) clearTimeout(timer);
    gone.clear();
    offDisconnect();
    offUnload();
    const left = (surfaces.get(cardId) ?? 1) - 1;
    if (left > 0) surfaces.set(cardId, left);
    else surfaces.delete(cardId);
  };
}

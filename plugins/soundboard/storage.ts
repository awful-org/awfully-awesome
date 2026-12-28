import { openDB, type IDBPDatabase } from "idb";

export const MAX_SOUNDS = 9;
export const DEFAULT_SOUND_VOLUME = 0.5;
/** Persistent guardrail for future hosts with a larger call-audio ceiling. */
export const MAX_STORED_SOUND_SECONDS = 60;
const DB_NAME = "awful-plugin-soundboard";
const STORE = "sounds";

export interface SoundRecord {
  ownerDid: string;
  slot: number;
  id: string;
  name: string;
  blob: Blob;
  durationMs: number;
  volume: number;
  /** Emoji shown on the grid tile and the sidebar widget button. */
  emoji?: string;
  /** The audio the clip was cut from, kept so it can be cut again. Missing on
   * sounds saved before 1.2.0, and when the browser had no room for it. */
  source?: Blob;
  /** Where in `source` the clip lies, in seconds. */
  cropStart?: number;
  cropEnd?: number;
  createdAt: number;
  schemaVersion: 1;
}

/** A clip cut anew from its source. */
export type NewClip = Pick<SoundRecord, "blob" | "durationMs" | "source" | "cropStart" | "cropEnd">;

let dbPromise: Promise<IDBPDatabase> | null = null;
const listeners = new Set<() => void>();

function database(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, 1, {
    upgrade(db) {
      db.createObjectStore(STORE, { keyPath: ["ownerDid", "slot"] });
    },
  });
  return dbPromise;
}

function valid(record: unknown): record is SoundRecord {
  const sound = record as Partial<SoundRecord> | null;
  return !!sound &&
    typeof sound.ownerDid === "string" &&
    Number.isInteger(sound.slot) && sound.slot! >= 1 && sound.slot! <= MAX_SOUNDS &&
    typeof sound.id === "string" &&
    typeof sound.name === "string" &&
    sound.blob instanceof Blob &&
    typeof sound.durationMs === "number" &&
    sound.durationMs >= 250 &&
    sound.durationMs <= MAX_STORED_SOUND_SECONDS * 1000 &&
    (sound.volume === undefined ||
      (typeof sound.volume === "number" && Number.isFinite(sound.volume) && sound.volume >= 0 && sound.volume <= 1)) &&
    (sound.emoji === undefined ||
      (typeof sound.emoji === "string" && sound.emoji.length >= 1 && sound.emoji.length <= 16)) &&
    (sound.source === undefined ||
      (sound.source instanceof Blob &&
        typeof sound.cropStart === "number" && sound.cropStart >= 0 &&
        typeof sound.cropEnd === "number" && Number.isFinite(sound.cropEnd) && sound.cropEnd > sound.cropStart)) &&
    sound.schemaVersion === 1;
}

/** With its source if there is room for it, else the clip alone: a sound that plays beats one that can be cut again. */
async function write(db: IDBPDatabase, record: SoundRecord): Promise<void> {
  try {
    await db.put(STORE, record);
  } catch (cause) {
    if (!record.source || (cause as DOMException | null)?.name !== "QuotaExceededError") throw cause;
    const { source: _source, cropStart: _start, cropEnd: _end, ...clip } = record;
    await db.put(STORE, clip);
  }
}

/** The first empty slot, or null when the board is full. */
export function freeSlot(sounds: Pick<SoundRecord, "slot">[]): number | null {
  const taken = new Set(sounds.map((sound) => sound.slot));
  for (let slot = 1; slot <= MAX_SOUNDS; slot++) if (!taken.has(slot)) return slot;
  return null;
}

export async function listSounds(ownerDid: string): Promise<SoundRecord[]> {
  if (!ownerDid) return [];
  const records = await (await database()).getAll(STORE);
  return records
    .filter((record) => valid(record) && record.ownerDid === ownerDid)
    .map((record) => ({ ...record, volume: record.volume ?? 1 }))
    .sort((a, b) => a.slot - b.slot);
}

export async function putSound(record: SoundRecord): Promise<void> {
  if (!valid(record)) throw new Error("Invalid sound record");
  const db = await database();
  const existing = await db.get(STORE, [record.ownerDid, record.slot]);
  if (existing) throw new Error("That soundboard slot is already occupied");
  await write(db, record);
  for (const listener of listeners) listener();
}

export async function updateSound(
  ownerDid: string,
  slot: number,
  changes: { name: string; volume: number; emoji?: string; clip?: NewClip }
): Promise<void> {
  const db = await database();
  const existing = await db.get(STORE, [ownerDid, slot]);
  if (!valid(existing) || existing.ownerDid !== ownerDid) throw new Error("Sound not found");
  const updated = {
    ...existing,
    ...changes.clip,
    name: changes.name.trim(),
    volume: changes.volume,
    emoji: changes.emoji ?? existing.emoji,
  };
  if ([...updated.name].length < 1 || [...updated.name].length > 32 || !valid(updated)) {
    throw new Error("Invalid sound changes");
  }
  await write(db, updated);
  for (const listener of listeners) listener();
}

export async function deleteSound(ownerDid: string, slot: number): Promise<void> {
  if (!ownerDid || !Number.isInteger(slot) || slot < 1 || slot > MAX_SOUNDS) {
    throw new Error("Invalid sound slot");
  }
  await (await database()).delete(STORE, [ownerDid, slot]);
  for (const listener of listeners) listener();
}

export function onLibraryChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests only: closes the cached connection so each fake IndexedDB starts clean. */
export async function resetSoundboardStorageForTests(): Promise<void> {
  if (dbPromise) (await dbPromise).close();
  dbPromise = null;
  listeners.clear();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

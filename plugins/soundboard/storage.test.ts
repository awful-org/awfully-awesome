import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteSound,
  freeSlot,
  DEFAULT_SOUND_VOLUME,
  listSounds,
  MAX_STORED_SOUND_SECONDS,
  onLibraryChange,
  putSound,
  resetSoundboardStorageForTests,
  updateSound,
  type SoundRecord,
} from "./storage";

function sound(ownerDid: string, slot: number): SoundRecord {
  return {
    ownerDid,
    slot,
    id: `${ownerDid}-${slot}`,
    name: `Sound ${slot}`,
    blob: new Blob(["wav"], { type: "audio/wav" }),
    durationMs: 1000,
    volume: 1,
    createdAt: 1,
    schemaVersion: 1,
  };
}

afterEach(() => resetSoundboardStorageForTests());

describe("soundboard storage", () => {
  it("uses a quieter fifty-percent default for new sounds", () => {
    expect(DEFAULT_SOUND_VOLUME).toBe(0.5);
  });

  it("isolates records by DID and keeps stable slot order", async () => {
    await putSound(sound("did:a", 9));
    await putSound(sound("did:b", 1));
    await putSound(sound("did:a", 2));
    expect((await listSounds("did:a")).map((s) => s.slot)).toEqual([2, 9]);
    expect((await listSounds("did:b")).map((s) => s.slot)).toEqual([1]);
  });

  it("refuses implicit replacement of an occupied slot", async () => {
    await putSound(sound("did:a", 1));
    await expect(putSound({ ...sound("did:a", 1), name: "Replacement" }))
      .rejects.toThrow("occupied");
    expect((await listSounds("did:a"))[0].name).toBe("Sound 1");
  });

  it("deletes only the selected owner slot and notifies observers", async () => {
    const listener = vi.fn();
    const unsubscribe = onLibraryChange(listener);
    await putSound(sound("did:a", 1));
    await putSound(sound("did:a", 2));
    await deleteSound("did:a", 1);
    unsubscribe();
    expect((await listSounds("did:a")).map((s) => s.slot)).toEqual([2]);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("rejects records outside the slots or persistent duration guardrail", async () => {
    const boundaryMs = MAX_STORED_SOUND_SECONDS * 1000;
    await expect(putSound({ ...sound("did:a", 9), durationMs: boundaryMs }))
      .resolves.toBeUndefined();
    expect((await listSounds("did:a"))[0].durationMs).toBe(boundaryMs);
    await expect(putSound(sound("did:a", 10))).rejects.toThrow("Invalid");
    await expect(putSound({ ...sound("did:a", 1), durationMs: boundaryMs + 1 }))
      .rejects.toThrow("Invalid");
  });

  it("updates only the editable name and volume fields", async () => {
    const original = sound("did:a", 2);
    await putSound(original);
    await updateSound("did:a", 2, { name: "  Edited  ", volume: 0.4 });
    expect((await listSounds("did:a"))[0])
      .toEqual({ ...original, name: "Edited", volume: 0.4 });
  });

  it("stores an emoji and keeps it across name-only edits", async () => {
    await putSound({ ...sound("did:a", 3), emoji: "\u{1F525}" });
    await updateSound("did:a", 3, { name: "Renamed", volume: 1 });
    expect((await listSounds("did:a"))[0].emoji).toBe("\u{1F525}");
    await updateSound("did:a", 3, { name: "Renamed", volume: 1, emoji: "\u{1F4A5}" });
    expect((await listSounds("did:a"))[0].emoji).toBe("\u{1F4A5}");
  });

  it("rejects an oversized emoji string", async () => {
    await expect(putSound({ ...sound("did:a", 4), emoji: "x".repeat(17) }))
      .rejects.toThrow("Invalid");
  });

  it("rejects invalid edits without changing the sound", async () => {
    const original = sound("did:a", 2);
    await putSound(original);
    await expect(updateSound("did:a", 2, { name: "", volume: 1.1 }))
      .rejects.toThrow("Invalid");
    expect((await listSounds("did:a"))[0]).toEqual(original);
  });

  it("loads legacy records without a volume at full volume", async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("awful-plugin-soundboard", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("sounds", { keyPath: ["ownerDid", "slot"] });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction("sounds", "readwrite");
        const { volume: _, ...legacy } = sound("did:a", 1);
        transaction.objectStore("sounds").put(legacy);
        transaction.onerror = () => reject(transaction.error);
        transaction.oncomplete = () => { db.close(); resolve(); };
      };
    });
    expect((await listSounds("did:a"))[0].volume).toBe(1);
  });

  it("keeps the source of a clip and cuts a new one from it", async () => {
    const source = new Blob(["the whole mp3"]);
    await putSound({ ...sound("did:a", 1), source, cropStart: 1, cropEnd: 2 });
    const blob = new Blob(["new wav"]);
    await updateSound("did:a", 1, {
      name: "Recut",
      volume: 1,
      clip: { blob, durationMs: 3000, source, cropStart: 4, cropEnd: 7 },
    });
    const [saved] = await listSounds("did:a");
    expect(saved).toMatchObject({ name: "Recut", durationMs: 3000, cropStart: 4, cropEnd: 7 });
    expect(await saved.blob.text()).toBe("new wav");
    expect(await saved.source!.text()).toBe("the whole mp3");
  });

  it("refuses a source with no place in it", async () => {
    await expect(putSound({ ...sound("did:a", 1), source: new Blob(["x"]) })).rejects.toThrow("Invalid");
    await expect(putSound({ ...sound("did:a", 1), source: new Blob(["x"]), cropStart: 2, cropEnd: 1 }))
      .rejects.toThrow("Invalid");
  });

  it("saves the clip alone when there is no room for its source", async () => {
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value) {
      if (value.source) throw new DOMException("full", "QuotaExceededError");
      return put.call(this, value);
    });
    await putSound({ ...sound("did:a", 1), source: new Blob(["big"]), cropStart: 0, cropEnd: 1 });
    spy.mockRestore();
    const [saved] = await listSounds("did:a");
    expect(saved.name).toBe("Sound 1");
    expect(saved.source).toBeUndefined();
  });

  it("finds the first empty slot", () => {
    expect(freeSlot([])).toBe(1);
    expect(freeSlot([{ slot: 1 }, { slot: 3 }])).toBe(2);
    expect(freeSlot(Array.from({ length: 9 }, (_, i) => ({ slot: i + 1 })))).toBeNull();
  });
});

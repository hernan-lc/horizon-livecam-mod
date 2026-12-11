import type { TabAudioCapture } from "./recording";

/** Browser-local raw preview captures. No viewer locations or credentials. */
const DB_NAME = "livecam-recordings";
const DB_VERSION = 1;
const STORE = "takes";
const MAX_SAVED_TAKES = 4;
const MAX_SAVED_BYTES = 160 * 1024 * 1024;

export type CaptureIssue = "stopped" | "sourceLost" | "recorderFailed" | "limit" |
  "failed" | "busy" | "camera" | "interrupted" | "stalled" | "invalidDraft";

export interface RecordedTake {
  id: string;
  projectId: string;
  blob: Blob;
  filename: string;
  createdAt: number;
  mode: "manual" | "sequence";
  completed: number;
  total: number;
  /** Older captures predate opt-in audio and are silent. */
  tabAudio?: TabAudioCapture;
  issue?: CaptureIssue;
  shotId?: string;
  shotName?: string;
}

/** Newest first. Enforce both bounds without dropping the newest supported take. */
export function retainedTakes(takes: readonly RecordedTake[]): RecordedTake[] {
  const unique = new Map(takes.map(take => [take.id, take]));
  const ordered = Array.from(unique.values()).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  let bytes = 0;
  return ordered.filter((take, index) => {
    bytes += take.blob.size;
    return index < MAX_SAVED_TAKES && bytes <= MAX_SAVED_BYTES;
  });
}

function openTakes(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Capture database is blocked"));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

async function withTakes<T>(mode: IDBTransactionMode, apply: (store: IDBObjectStore, tx: IDBTransaction, result: (data: T) => void) => void): Promise<T> {
  const database = await openTakes();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction(STORE, mode);
      let output: T;
      tx.oncomplete = () => resolve(output);
      tx.onabort = () => reject(tx.error ?? new Error("Capture transaction aborted"));
      try { apply(tx.objectStore(STORE), tx, value => { output = value; }); }
      catch (error) { tx.abort(); reject(error); }
    });
  } finally { database.close(); }
}

export function readTakes(projectId: string): Promise<RecordedTake[]> {
  return withTakes<RecordedTake[]>("readonly", (store, _tx, result) => {
    const request = store.getAll();
    request.onsuccess = () => result(retainedTakes(request.result.filter(take => take.projectId === projectId)));
  });
}

export function putTake(take: RecordedTake): Promise<void> {
  return withTakes<void>("readwrite", (store, _tx, result) => {
    const request = store.getAll();
    request.onsuccess = () => {
      const kept = new Set(retainedTakes([...request.result, take]).map(row => row.id));
      for (const row of request.result) if (!kept.has(row.id)) store.delete(row.id);
      if (kept.has(take.id)) store.put(take);
      result();
    };
  });
}

export function removeTake(id: string): Promise<void> {
  return withTakes<void>("readwrite", (store, _tx, result) => { store.delete(id); result(); });
}

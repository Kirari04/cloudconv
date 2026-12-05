import type { MediaType } from '../catalog';
import type { UploadOptions, UploadSession } from '../upload';

/**
 * What survives a page reload for one queued file. Uploads that never got a job can be
 * resumed by re-selecting the same file; files with a job are re-attached by polling.
 */
export type StoredItem = {
  id: string;
  fingerprint: string;
  name: string;
  size: number;
  type: MediaType | 'unknown';
  options: UploadOptions;
  session?: UploadSession;
  jobId?: string;
  token?: string;
  phase?: 'uploading' | 'converting' | 'finished' | 'error' | 'canceled';
  downloadUrl?: string;
  outputSizeBytes?: number;
  updatedAt: number;
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const KEY = 'cloudconv.queue.v1';
const PREFS_KEY = 'cloudconv.prefs.v1';
export const MAX_AGE_MS = 1000 * 60 * 60 * 48;

export function fingerprint(file: Pick<File, 'name' | 'size' | 'lastModified'>) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export function createSessionStore(storage: StorageLike | null = safeStorage(), now: () => number = Date.now) {
  const read = (): StoredItem[] => {
    if (!storage) return [];
    try {
      const parsed = JSON.parse(storage.getItem(KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.id === 'string') : [];
    } catch {
      return [];
    }
  };
  const write = (items: StoredItem[]) => {
    if (!storage) return;
    try {
      if (items.length === 0) storage.removeItem(KEY);
      else storage.setItem(KEY, JSON.stringify(items));
    } catch {
      /* quota or privacy mode: recovery is best-effort */
    }
  };
  return {
    /** Entries younger than MAX_AGE_MS; stale ones are dropped from storage. */
    list(): StoredItem[] {
      const cutoff = now() - MAX_AGE_MS;
      const all = read();
      const fresh = all.filter((item) => item.updatedAt >= cutoff);
      if (fresh.length !== all.length) write(fresh);
      return fresh;
    },
    upsert(item: Omit<StoredItem, 'updatedAt'> & Partial<Pick<StoredItem, 'updatedAt'>>) {
      const items = read().filter((entry) => entry.id !== item.id);
      items.push({ ...item, updatedAt: now() });
      write(items);
    },
    update(id: string, changes: Partial<StoredItem>) {
      const items = read();
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) return;
      items[index] = { ...items[index], ...changes, updatedAt: now() };
      write(items);
    },
    remove(id: string) {
      write(read().filter((entry) => entry.id !== id));
    }
  };
}

export type SessionStore = ReturnType<typeof createSessionStore>;

/** Remembered output choice per media type, so repeat visits start where the user left off. */
export type OutputPrefs = Partial<Record<MediaType, { targetFormat: string; preset: string }>>;

export function loadPrefs(storage: StorageLike | null = safeStorage()): OutputPrefs {
  try {
    return JSON.parse(storage?.getItem(PREFS_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export function savePrefs(prefs: OutputPrefs, storage: StorageLike | null = safeStorage()) {
  try {
    storage?.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

function safeStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

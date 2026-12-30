import { describe, expect, it } from 'vitest';
import { readSelection, timestamp } from './timing';
import { createSessionStore, fingerprint, MAX_AGE_MS, type StoredItem } from './sessions';
import { formatGroupLabel, isStartable, itemPercent, nextUploads, summarize, type QueueItemLike } from './state';
import { bytesAlreadyUploaded, chunkBounds, isRetryableStatus, isTransient, needsReupload, pendingChunks, retryDelay } from '../upload';
import { ApiError } from '../api';
import { safeNext } from '../pages/auth';

const item = (overrides: Partial<QueueItemLike>): QueueItemLike => ({ id: Math.random().toString(36), type: 'video', status: 'ready', hasFile: true, ...overrides });

describe('queue state', () => {
  it('only starts supported files that are ready and still have their File', () => {
    expect(isStartable(item({}))).toBe(true);
    expect(isStartable(item({ type: 'unknown' }))).toBe(false);
    expect(isStartable(item({ hasFile: false }))).toBe(false);
    expect(isStartable(item({ status: 'finished' }))).toBe(false);
  });

  it('respects the upload concurrency limit, counting paused uploads as busy', () => {
    const items = [item({ status: 'paused' }), item({ status: 'waiting' }), item({ status: 'waiting' }), item({ status: 'converting' })];
    expect(nextUploads(items, 1)).toHaveLength(0);
    expect(nextUploads(items, 2).map((entry) => entry.id)).toEqual([items[1].id]);
    expect(nextUploads(items, 5)).toHaveLength(2);
    expect(nextUploads([item({ status: 'waiting' })], 0)).toHaveLength(1);
  });

  it('never hands out waiting items whose file is gone', () => {
    expect(nextUploads([item({ status: 'waiting', hasFile: false })], 3)).toHaveLength(0);
  });

  it('weights upload as the first half of overall progress', () => {
    expect(itemPercent({ status: 'uploading', uploadPercent: 50 })).toBe(25);
    expect(itemPercent({ status: 'converting', uploadPercent: 100, convertPercent: 50 })).toBe(75);
    expect(itemPercent({ status: 'finished' })).toBe(100);
    expect(itemPercent({ status: 'waiting', uploadPercent: 80 })).toBe(0);
  });

  it('summarizes counts and combined progress', () => {
    const summary = summarize([
      item({ status: 'ready', type: 'audio' }),
      item({ status: 'uploading', uploadPercent: 100 }),
      item({ status: 'finished' }),
      item({ status: 'error' }),
      item({ status: 'interrupted', hasFile: false }),
      item({ status: 'unsupported', type: 'unknown' })
    ]);
    expect(summary).toMatchObject({ total: 6, ready: 1, active: 1, finished: 1, failed: 1, interrupted: 1, unsupported: 1, percent: 75 });
    expect(summary.readyByType.audio).toBe(1);
  });

  it('labels output groups relative to the input type', () => {
    expect(formatGroupLabel('video', 'audio')).toBe('Extract audio');
    expect(formatGroupLabel('image', 'video')).toBe('Animation');
    expect(formatGroupLabel('audio', 'audio')).toBe('Audio');
  });
});

describe('resume math', () => {
  it('lists every chunk for a fresh upload and only missing ones when resuming', () => {
    expect(pendingChunks(3)).toEqual([0, 1, 2]);
    expect(pendingChunks(5, [4, 1, 9, -1])).toEqual([1, 4]);
    expect(pendingChunks(5, [])).toEqual([]);
  });

  it('computes chunk bounds and bytes the server already has', () => {
    expect(chunkBounds(2, 10, 25)).toEqual({ start: 20, end: 25 });
    expect(bytesAlreadyUploaded(25, 10, [0, 1, 2])).toBe(0);
    expect(bytesAlreadyUploaded(25, 10, [2])).toBe(20);
    expect(bytesAlreadyUploaded(25, 10, [])).toBe(25);
  });

  it('repeats lost or failed requests only when repeating can help', () => {
    expect(isTransient(new ApiError('offline', 0))).toBe(true);
    expect(isTransient(new ApiError('gateway timeout', 504))).toBe(true);
    expect(isTransient(new ApiError('daily conversion limit reached', 429))).toBe(false);
    expect(isTransient(new ApiError('invalid options', 400))).toBe(false);
    expect(isTransient(new TypeError('bug'))).toBe(false);
  });

  it('re-uploads only when the server no longer holds the source', () => {
    expect(needsReupload(new ApiError('upload source is no longer available', 409))).toBe(true);
    expect(needsReupload(new ApiError('upload is not available for completion', 400))).toBe(true);
    expect(needsReupload(new ApiError('upload has 2 missing chunks', 400))).toBe(true);
    expect(needsReupload(new ApiError('unsupported option for target format', 400))).toBe(false);
    expect(needsReupload(new ApiError('offline', 0))).toBe(false);
  });

  it('retries only transient failures, with capped backoff', () => {
    expect(isRetryableStatus(0)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(403)).toBe(false);
    expect(retryDelay(1)).toBe(1000);
    expect(retryDelay(3)).toBe(4000);
    expect(retryDelay(20)).toBe(15000);
  });
});

describe('session store', () => {
  const memory = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key)
    };
  };
  const entry = (id: string): Omit<StoredItem, 'updatedAt'> => ({
    id,
    fingerprint: `${id}.mp4:10:1`,
    name: `${id}.mp4`,
    size: 10,
    type: 'video',
    options: { targetFormat: 'webm', preset: 'balanced', options: {} },
    session: { uploadId: 'u1', token: 't', chunkSizeBytes: 5, chunkCount: 2 },
    phase: 'uploading'
  });

  it('stores, updates and removes entries', () => {
    const store = createSessionStore(memory(), () => 1000);
    store.upsert(entry('a'));
    store.upsert(entry('b'));
    store.update('a', { jobId: 'j1', phase: 'converting' });
    expect(store.list().find((item) => item.id === 'a')).toMatchObject({ jobId: 'j1', phase: 'converting' });
    store.remove('b');
    expect(store.list().map((item) => item.id)).toEqual(['a']);
  });

  it('drops entries older than the recovery window', () => {
    let now = 0;
    const storage = memory();
    const store = createSessionStore(storage, () => now);
    store.upsert(entry('old'));
    now = MAX_AGE_MS + 1;
    store.upsert(entry('new'));
    expect(store.list().map((item) => item.id)).toEqual(['new']);
  });

  it('survives corrupt or missing storage', () => {
    const storage = memory();
    storage.setItem('cloudconv.queue.v1', '{not json');
    expect(createSessionStore(storage).list()).toEqual([]);
    expect(createSessionStore(null).list()).toEqual([]);
  });

  it('fingerprints files by name, size and modification time', () => {
    expect(fingerprint({ name: 'a.mov', size: 3, lastModified: 7 })).toBe('a.mov:3:7');
  });
});

describe('login redirects', () => {
  it('only follows same-origin paths', () => {
    expect(safeNext('/admin', '/')).toBe('/admin');
    expect(safeNext('//evil.example', '/')).toBe('/');
    expect(safeNext('/\\evil.example', '/')).toBe('/');
    expect(safeNext('https://evil.example', '/')).toBe('/');
    expect(safeNext(null, '/x')).toBe('/x');
  });
});

describe('clip timing', () => {
  it('accepts seconds and clock times with millisecond precision', () => {
    expect(readSelection('1.5', '01:02.375')).toEqual({ startMs: 1500, endMs: 62375 });
    expect(readSelection('1:02:03,004', '')).toEqual({ startMs: 3723004 });
    expect(timestamp(3723004)).toBe('1:02:03.004');
    expect(timestamp(0)).toBe('00:00.000');
  });

  it('rejects invalid positions and reversed, empty or out-of-range clips', () => {
    for (const value of ['', 'NaN', '-1', '00:60', '0.0001', '1e2', '1:2:3:4']) {
      expect(() => readSelection(value, '')).toThrow();
    }
    expect(() => readSelection('2', '1')).toThrow();
    expect(() => readSelection('2', '2')).toThrow();
    expect(() => readSelection('2', '', 2000)).toThrow();
    expect(() => readSelection('1', '2.001', 2000)).toThrow();
    expect(readSelection('1.999', '2', 2000)).toEqual({ startMs: 1999, endMs: 2000 });
  });
});

describe('source reuse', () => {
  it('schedules each source once until the upload slot is released', () => {
    const sourceFile = new File(['video'], 'clip.mp4');
    const first = item({ status: 'waiting', sourceFile });
    const extra = item({ status: 'waiting', sourceFile });
    const independent = item({ status: 'waiting', sourceFile: new File(['photo'], 'file.jpg') });
    const list = [first, extra, independent];
    expect(nextUploads(list, 3)).toEqual([first, independent]);
    first.status = 'uploading';
    expect(nextUploads(list, 3)).toEqual([independent]);
    first.status = 'converting';
    expect(nextUploads(list, 3)).toEqual([extra, independent]);
  });
});

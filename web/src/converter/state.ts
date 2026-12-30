import type { MediaType } from '../catalog';
import type { UploadPhase } from '../upload';

export type ItemStatus =
  | 'ready'
  | 'unsupported'
  | 'waiting'
  | 'interrupted'
  | UploadPhase;

export type QueueItemLike = {
  id: string;
  type: MediaType | 'unknown';
  status: ItemStatus;
  uploadPercent?: number;
  convertPercent?: number;
  hasFile: boolean;
  sourceFile?: File;
};

export const ACTIVE: ReadonlySet<ItemStatus> = new Set(['waiting', 'uploading', 'paused', 'queued', 'converting']);
export const TERMINAL: ReadonlySet<ItemStatus> = new Set(['finished', 'error', 'canceled']);
/** Statuses that hold one of the client's concurrent upload slots. */
export const HOLDS_UPLOAD_SLOT: ReadonlySet<ItemStatus> = new Set(['uploading', 'paused']);

export function isStartable(item: QueueItemLike) {
  return item.status === 'ready' && item.type !== 'unknown' && item.hasFile;
}

export function nextUploads(items: QueueItemLike[], maxConcurrent: number) {
  const busy = items.filter((item) => HOLDS_UPLOAD_SLOT.has(item.status)).length;
  const free = Math.max(0, Math.max(1, maxConcurrent) - busy);
  // Only one output at a time may upload a given local File. Other files can run in parallel.
  const uploading = new Set(items.filter((item) => HOLDS_UPLOAD_SLOT.has(item.status)).map((item) => item.sourceFile));
  return items.filter((item) => {
    if (item.status !== 'waiting' || !item.hasFile || (item.sourceFile && uploading.has(item.sourceFile))) return false;
    if (item.sourceFile) uploading.add(item.sourceFile);
    return true;
  }).slice(0, free);
}

export type QueueSummary = {
  total: number;
  ready: number;
  active: number;
  finished: number;
  failed: number;
  canceled: number;
  interrupted: number;
  unsupported: number;
  /** Combined progress for items that were started, 0–100. Upload counts as the first half. */
  percent: number;
  readyByType: Record<MediaType, number>;
};

export function summarize(items: QueueItemLike[]): QueueSummary {
  const readyByType: Record<MediaType, number> = { video: 0, audio: 0, image: 0 };
  let started = 0;
  let progress = 0;
  const summary = { total: items.length, ready: 0, active: 0, finished: 0, failed: 0, canceled: 0, interrupted: 0, unsupported: 0 };
  for (const item of items) {
    if (isStartable(item)) {
      summary.ready += 1;
      readyByType[item.type as MediaType] += 1;
    }
    if (item.status === 'unsupported') summary.unsupported += 1;
    if (item.status === 'interrupted') summary.interrupted += 1;
    if (ACTIVE.has(item.status)) summary.active += 1;
    if (item.status === 'finished') summary.finished += 1;
    if (item.status === 'error') summary.failed += 1;
    if (item.status === 'canceled') summary.canceled += 1;
    if (ACTIVE.has(item.status) || item.status === 'finished') {
      started += 1;
      progress += itemPercent(item);
    }
  }
  return { ...summary, percent: started ? Math.round(progress / started) : 0, readyByType };
}

export function itemPercent(item: Pick<QueueItemLike, 'status' | 'uploadPercent' | 'convertPercent'>) {
  if (item.status === 'finished') return 100;
  if (item.status === 'waiting' || item.status === 'ready') return 0;
  const upload = Math.min(100, Math.max(0, item.uploadPercent || 0));
  const convert = Math.min(100, Math.max(0, item.convertPercent || 0));
  if (item.status === 'uploading' || item.status === 'paused') return upload / 2;
  return 50 + convert / 2;
}

/** Group label for a target format, relative to the input media type. */
export function formatGroupLabel(input: MediaType, outputKind: string) {
  if (outputKind === 'animation') return 'Animation';
  if (input === 'video') return outputKind === 'video' ? 'Video' : outputKind === 'audio' ? 'Extract audio' : 'Still image';
  if (input === 'image') return outputKind === 'video' ? 'Animation' : 'Image';
  return outputKind === 'audio' ? 'Audio' : outputKind;
}

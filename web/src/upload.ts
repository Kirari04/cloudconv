import { api, ApiError, csrfHeaders } from './api';
import { cancelJob } from './jobs';

export type UploadOptions = {
  targetFormat: string;
  preset: string;
  options: Record<string, number | boolean | string>;
};

export type UploadPhase = 'uploading' | 'paused' | 'queued' | 'converting' | 'finished' | 'error' | 'canceled';

export type UploadProgress = {
  phase: UploadPhase;
  uploadPercent: number;
  convertPercent: number;
  message: string;
  bytesSent?: number;
  bytesPerSecond?: number;
  etaSeconds?: number;
  queuePosition?: number;
  /** True while chunks are being sent, i.e. when pausing has an effect. */
  pausable?: boolean;
  /** Set while a transient network failure is being retried. */
  reconnecting?: boolean;
  /** Where a failure happened, so the UI can offer the right recovery. */
  failedStage?: 'upload' | 'convert';
  downloadUrl?: string;
  outputSizeBytes?: number;
  /** ISO time after which the server deletes the converted file. */
  expiresAt?: string;
  /** The conversion finished, but its file was already removed by retention. */
  expired?: boolean;
  jobId?: string;
};

export type UploadSession = {
  uploadId: string;
  token: string;
  chunkSizeBytes: number;
  chunkCount: number;
};

export type UploadController = {
  pause(): void;
  resume(): void;
  cancel(): void;
  readonly paused: boolean;
};

export type UploadHooks = {
  onProgress: (progress: UploadProgress) => void;
  /** Called once the server-side upload session exists (new or resumed). */
  onSession?: (session: UploadSession) => void;
  /** Called once a conversion job exists for this upload. */
  onJob?: (jobId: string, token: string) => void;
};

type JobPayload = {
  id: string;
  status: string;
  queuePosition?: number;
  progressPercentage?: number;
  downloadUrl?: string;
  outputSizeBytes?: number;
  expiresAt?: string;
  expired?: boolean;
  error?: string;
};

const MAX_CHUNK_ATTEMPTS = 6;
const MAX_COMPLETE_ATTEMPTS = 8;
const POLL_INTERVAL_MS = 1000;

/** HTTP status of a failed request, 0 for network failures, -1 for anything else. */
export function statusOf(error: unknown) {
  return error instanceof ApiError ? error.status : -1;
}

class AbortedError extends Error {}

/** Chunk indexes still to send, in order. */
export function pendingChunks(chunkCount: number, missing?: number[] | null) {
  if (!missing) return Array.from({ length: chunkCount }, (_, index) => index);
  return [...missing].filter((index) => index >= 0 && index < chunkCount).sort((a, b) => a - b);
}

export function chunkBounds(index: number, chunkSize: number, fileSize: number) {
  const start = index * chunkSize;
  return { start, end: Math.min(fileSize, start + chunkSize) };
}

/** Bytes the server already holds, given the chunks it still misses. */
export function bytesAlreadyUploaded(fileSize: number, chunkSize: number, pending: number[]) {
  const missingBytes = pending.reduce((sum, index) => {
    const { start, end } = chunkBounds(index, chunkSize, fileSize);
    return sum + Math.max(0, end - start);
  }, 0);
  return Math.max(0, fileSize - missingBytes);
}

export function isRetryableStatus(status: number) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** Failures where repeating the same request later can succeed (excludes daily limits). */
export function isTransient(error: unknown) {
  const status = statusOf(error);
  return status !== 429 && isRetryableStatus(status) && status !== -1;
}

/** The server no longer holds the uploaded source, so the file must be sent again. */
export function needsReupload(error: unknown) {
  const status = statusOf(error);
  const message = error instanceof Error ? error.message : '';
  return status === 404 || status === 409 || (status === 400 && /unavailable|not available|missing chunk/i.test(message));
}

export function isSlotLimitError(message: string) {
  return /too many active uploads|queue is currently full/i.test(message);
}

export function retryDelay(attempt: number) {
  return Math.min(15000, 1000 * 2 ** Math.max(0, attempt - 1));
}

export function uploadAndConvert(
  file: File,
  options: UploadOptions,
  hooksOrProgress: UploadHooks | ((progress: UploadProgress) => void),
  resumeFrom?: UploadSession
): UploadController {
  const hooks: UploadHooks = typeof hooksOrProgress === 'function' ? { onProgress: hooksOrProgress } : hooksOrProgress;
  let paused = false;
  let canceled = false;
  let wake: (() => void) | undefined;
  let activeXHR: XMLHttpRequest | undefined;
  let jobId = '';
  let jobStatus = '';
  let token = '';
  let last: UploadProgress = { phase: 'uploading', uploadPercent: 0, convertPercent: 0, message: 'Starting upload' };

  const emit = (progress: UploadProgress) => {
    last = progress;
    hooks.onProgress(progress);
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const waitWhilePaused = async () => {
    while (paused && !canceled) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };

  const openWithRetry = async (from?: UploadSession) => {
    for (let attempt = 1; ; attempt += 1) {
      if (canceled) throw new AbortedError('Canceled');
      try {
        return await openSession(file, from);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (isSlotLimitError(message) && attempt < 120) {
          // The server limits parallel uploads per IP; wait for a slot instead of failing.
          emit({ phase: 'uploading', uploadPercent: 0, convertPercent: 0, message: 'Waiting for a free upload slot', reconnecting: false });
          await sleep(Math.min(10000, 2000 + attempt * 500));
          continue;
        }
        if (isTransient(error) && attempt < MAX_CHUNK_ATTEMPTS) {
          emit({ ...last, phase: 'uploading', reconnecting: true, message: 'Reconnecting' });
          await sleep(retryDelay(attempt));
          continue;
        }
        throw error;
      }
    }
  };

  const sendChunks = async (session: UploadSession, missing: number[] | null, resumed: boolean) => {
    const { chunkSizeBytes, chunkCount, uploadId } = session;
    const pending = pendingChunks(chunkCount, missing);
    let confirmed = bytesAlreadyUploaded(file.size, chunkSizeBytes, pending);
    const speed = createSpeedMeter();

    const report = (inFlight: number) => {
      const sent = Math.min(file.size, confirmed + inFlight);
      const bytesPerSecond = speed.rate();
      emit({
        phase: 'uploading',
        uploadPercent: file.size ? Math.floor((sent / file.size) * 100) : 100,
        convertPercent: 0,
        message: confirmed > 0 && sent === confirmed && resumed ? 'Resuming upload' : 'Uploading',
        pausable: true,
        bytesSent: sent,
        bytesPerSecond,
        etaSeconds: bytesPerSecond > 0 ? (file.size - sent) / bytesPerSecond : undefined
      });
    };
    report(0);

    for (const index of pending) {
      const { start, end } = chunkBounds(index, chunkSizeBytes, file.size);
      for (let attempt = 1; ; attempt += 1) {
        if (canceled) throw new AbortedError('Canceled');
        if (paused) {
          emit({ ...last, phase: 'paused', message: 'Paused', bytesPerSecond: 0, etaSeconds: undefined });
          await waitWhilePaused();
          if (canceled) throw new AbortedError('Canceled');
          speed.reset();
        }
        try {
          await sendChunk(uploadId, index, file.slice(start, end), start, end, file.size, token, (loaded) => {
            speed.sample(confirmed + loaded);
            report(loaded);
          });
          break;
        } catch (error) {
          if (canceled) throw new AbortedError('Canceled');
          if (paused && error instanceof AbortedError) {
            attempt -= 1;
            continue;
          }
          if (!isTransient(error) || attempt >= MAX_CHUNK_ATTEMPTS) throw error;
          const delay = retryDelay(attempt);
          emit({
            ...last,
            phase: 'uploading',
            reconnecting: true,
            bytesPerSecond: 0,
            etaSeconds: undefined,
            message: `Connection lost, retrying in ${Math.round(delay / 1000)}s`
          });
          await sleep(delay);
        }
      }
      confirmed += end - start;
      report(0);
    }
  };

  /** Completing is idempotent on the server, so a lost response is safe to repeat. */
  const completeWithRetry = async (uploadId: string) => {
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    for (let attempt = 1; ; attempt += 1) {
      if (canceled) throw new AbortedError('Canceled');
      try {
        return await api<{ job: JobPayload }>(`/api/uploads/${uploadId}/complete${query}`, {
          method: 'POST',
          headers: token ? { 'X-CloudConv-Token': token } : undefined,
          body: JSON.stringify(options)
        });
      } catch (error) {
        if (!isTransient(error) || attempt >= MAX_COMPLETE_ATTEMPTS) throw error;
        emit({ ...last, phase: 'uploading', reconnecting: true, message: 'Reconnecting' });
        await sleep(retryDelay(attempt));
      }
    }
  };

  void (async () => {
    try {
      let from = resumeFrom;
      let complete: { job: JobPayload } | undefined;
      while (!complete) {
        const opened = await openWithRetry(from);
        token = opened.session.token;
        hooks.onSession?.(opened.session);
        if (!opened.uploaded) await sendChunks(opened.session, opened.missing, Boolean(from));
        if (canceled) throw new AbortedError('Canceled');
        // Still "uploading" until the server has assembled the file: it counts against the upload slot.
        emit({
          phase: 'uploading',
          uploadPercent: 100,
          convertPercent: 0,
          message: opened.uploaded ? 'Starting conversion' : 'Finishing upload',
          bytesSent: file.size,
          bytesPerSecond: 0,
          etaSeconds: undefined,
          reconnecting: false
        });
        try {
          complete = await completeWithRetry(opened.session.uploadId);
        } catch (error) {
          // A retry reused the server's copy, but retention or an admin removed it since: send the file again.
          if (opened.uploaded && from && needsReupload(error)) {
            from = undefined;
            continue;
          }
          throw error;
        }
      }
      jobId = complete.job.id;
      jobStatus = complete.job.status;
      hooks.onJob?.(jobId, token);
      if (canceled) {
        await cancelJob(jobId, token).catch(() => undefined);
        throw new AbortedError('Canceled');
      }
      await pollJob(jobId, token, emit, () => canceled, (status) => {
        jobStatus = status;
      });
    } catch (error) {
      if (canceled || error instanceof AbortedError) {
        emit({ ...last, phase: 'canceled', message: 'Canceled', bytesPerSecond: 0, etaSeconds: undefined, reconnecting: false });
        return;
      }
      emit({
        ...last,
        phase: 'error',
        reconnecting: false,
        bytesPerSecond: 0,
        etaSeconds: undefined,
        failedStage: jobId ? 'convert' : 'upload',
        message: error instanceof Error ? error.message : 'Upload failed',
        jobId: jobId || undefined
      });
    }
  })();

  async function sendChunk(
    uploadId: string,
    index: number,
    body: Blob,
    start: number,
    end: number,
    total: number,
    uploadToken: string,
    onLoaded: (loaded: number) => void
  ) {
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXHR = xhr;
      xhr.open('PUT', `/api/uploads/${uploadId}/chunks/${index}`);
      Object.entries(csrfHeaders()).forEach(([key, value]) => xhr.setRequestHeader(key, value));
      xhr.setRequestHeader('Content-Range', `bytes ${start}-${end - 1}/${total}`);
      if (uploadToken) xhr.setRequestHeader('X-CloudConv-Token', uploadToken);
      xhr.upload.onprogress = (event) => onLoaded(event.loaded);
      xhr.onload = () => {
        activeXHR = undefined;
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        reject(new ApiError(errorMessage(xhr.responseText) || `Chunk upload failed (${xhr.status})`, xhr.status));
      };
      xhr.onerror = () => {
        activeXHR = undefined;
        reject(new ApiError('Could not reach the server. Check your connection.', 0));
      };
      xhr.onabort = () => {
        activeXHR = undefined;
        reject(new AbortedError('Aborted'));
      };
      xhr.send(body);
    });
  }

  return {
    get paused() {
      return paused;
    },
    pause() {
      if (canceled || last.phase !== 'uploading' || !last.pausable) return;
      paused = true;
      activeXHR?.abort();
      emit({ ...last, phase: 'paused', message: 'Paused', bytesPerSecond: 0, etaSeconds: undefined });
    },
    resume() {
      if (!paused) return;
      paused = false;
      emit({ ...last, phase: 'uploading', message: 'Uploading' });
      wake?.();
    },
    cancel() {
      if (canceled) return;
      canceled = true;
      paused = false;
      activeXHR?.abort();
      wake?.();
      if (jobId && (jobStatus === 'queued' || jobStatus === 'converting')) {
        void cancelJob(jobId, token).catch(() => undefined);
      }
    }
  };
}

/** Follow an existing job (e.g. one recovered after a page reload). */
export function trackJob(jobId: string, token: string, onProgress: (progress: UploadProgress) => void) {
  let stopped = false;
  let status = '';
  void pollJob(jobId, token, onProgress, () => stopped, (next) => {
    status = next;
  }).catch((error) => {
    if (stopped) return;
    const status = statusOf(error);
    onProgress({
      phase: 'error',
      uploadPercent: 100,
      convertPercent: 0,
      failedStage: 'convert',
      message:
        status === 401
          ? 'Sign in again to access this file'
          : status === 403 || status === 404
            ? 'No longer available on this server'
            : error instanceof Error
              ? error.message
              : 'Could not load job',
      jobId
    });
  });
  return {
    stop() {
      stopped = true;
    },
    async cancel() {
      stopped = true;
      if (status === 'queued' || status === 'converting' || status === '') await cancelJob(jobId, token);
    }
  };
}

type OpenedSession = {
  session: UploadSession;
  missing: number[] | null;
  /** The server already holds the whole file (e.g. retrying a failed conversion). */
  uploaded: boolean;
};

async function openSession(file: File, resumeFrom?: UploadSession): Promise<OpenedSession> {
  if (resumeFrom) {
    let status: { upload: { status: string; chunkCount: number; chunkSizeBytes: number }; missingChunks: number[] | null } | undefined;
    try {
      status = await api(`/api/uploads/${resumeFrom.uploadId}`, {
        headers: resumeFrom.token ? { 'X-CloudConv-Token': resumeFrom.token } : undefined
      });
    } catch (error) {
      // A flaky connection must not throw away a half-finished upload; only a gone session starts over.
      if (isTransient(error)) throw error;
    }
    if (status?.upload.status === 'uploading') {
      return {
        session: { ...resumeFrom, chunkCount: status.upload.chunkCount, chunkSizeBytes: status.upload.chunkSizeBytes },
        missing: status.missingChunks || [],
        uploaded: false
      };
    }
    if (status?.upload.status === 'complete') return { session: resumeFrom, missing: [], uploaded: true };
  }
  const init = await api<{ uploadId: string; chunkSizeBytes: number; chunkCount: number; token?: string; missingChunks?: number[] }>('/api/uploads', {
    method: 'POST',
    body: JSON.stringify({ filename: file.name, size: file.size, mime: file.type })
  });
  return {
    session: { uploadId: init.uploadId, token: init.token || '', chunkSizeBytes: init.chunkSizeBytes, chunkCount: init.chunkCount },
    missing: init.missingChunks || null,
    uploaded: false
  };
}

async function pollJob(
  jobId: string,
  token: string,
  onProgress: (progress: UploadProgress) => void,
  stopped: () => boolean,
  onStatus: (status: string) => void
) {
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  let failures = 0;
  let last: UploadProgress = { phase: 'converting', uploadPercent: 100, convertPercent: 0, message: 'Converting', jobId };
  const emit = (progress: UploadProgress) => {
    last = progress;
    onProgress(progress);
  };
  for (;;) {
    if (stopped()) return;
    let job: JobPayload;
    try {
      job = await api<JobPayload>(`/api/jobs/${jobId}${query}`);
      failures = 0;
    } catch (error) {
      // The job keeps running on the server; keep following it through outages and sleep/wake.
      if (!isTransient(error)) throw error;
      failures += 1;
      onProgress({ ...last, reconnecting: true, message: 'Reconnecting' });
      await new Promise((resolve) => setTimeout(resolve, retryDelay(failures)));
      continue;
    }
    if (stopped()) return;
    onStatus(job.status);
    if (job.status === 'finished' && (job.expired || !job.downloadUrl)) {
      emit({ phase: 'error', uploadPercent: 100, convertPercent: 100, failedStage: 'convert', expired: true, message: 'Download expired', jobId });
      return;
    }
    if (job.status === 'finished') {
      emit({
        phase: 'finished',
        uploadPercent: 100,
        convertPercent: 100,
        message: 'Done',
        downloadUrl: job.downloadUrl,
        outputSizeBytes: job.outputSizeBytes,
        expiresAt: job.expiresAt,
        jobId
      });
      return;
    }
    if (job.status === 'error' || job.status === 'canceled' || job.status === 'removed') {
      emit({
        phase: job.status === 'error' ? 'error' : 'canceled',
        uploadPercent: 100,
        convertPercent: job.progressPercentage || 0,
        failedStage: 'convert',
        message: job.status === 'error' ? job.error || 'Conversion failed' : job.status === 'removed' ? 'Removed by an administrator' : 'Canceled',
        jobId
      });
      return;
    }
    emit({
      phase: job.status === 'queued' ? 'queued' : 'converting',
      uploadPercent: 100,
      convertPercent: job.progressPercentage || 0,
      queuePosition: job.queuePosition,
      message: job.status === 'queued' ? (job.queuePosition ? `In queue, position ${job.queuePosition}` : 'In queue') : 'Converting',
      jobId
    });
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** Fresh status of a finished job, so a stale page never hands out a dead link. */
export async function refreshDownload(jobId: string, token: string): Promise<{ downloadUrl?: string; expired: boolean }> {
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  try {
    const job = await api<JobPayload>(`/api/jobs/${jobId}${query}`);
    if (job.status === 'finished' && job.downloadUrl && !job.expired) return { downloadUrl: job.downloadUrl, expired: false };
    return { expired: true };
  } catch (error) {
    if (isTransient(error)) throw error;
    return { expired: true };
  }
}

function createSpeedMeter() {
  let lastBytes = -1;
  let lastTime = 0;
  let rate = 0;
  return {
    sample(bytes: number) {
      const now = performance.now();
      if (lastBytes >= 0 && now - lastTime >= 250) {
        const instant = ((bytes - lastBytes) / (now - lastTime)) * 1000;
        if (instant >= 0) rate = rate ? rate * 0.7 + instant * 0.3 : instant;
        lastBytes = bytes;
        lastTime = now;
      } else if (lastBytes < 0) {
        lastBytes = bytes;
        lastTime = now;
      }
    },
    rate: () => rate,
    reset() {
      lastBytes = -1;
      rate = 0;
    }
  };
}

function errorMessage(text: string) {
  try {
    return (JSON.parse(text) as { error?: string }).error || '';
  } catch {
    return '';
  }
}

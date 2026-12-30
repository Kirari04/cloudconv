import type { AppConfig } from '../api';
import {
  extension,
  detectMediaType,
  formatById,
  formatsFor,
  humanBytes,
  isAnimation,
  outputCapabilities,
  resetInvalidCodecOptions,
  type MediaType
} from '../catalog';
import { escapeHTML, formatDuration, isTypingTarget, modKey, patch } from '../ui/dom';
import { activateIcons } from '../ui/icons';
import { closeModal, isModalOpen, openModal } from '../ui/modal';
import { appHeader } from '../ui/shell';
import { toast } from '../ui/toast';
import { refreshDownload, trackJob, uploadAndConvert, type UploadController, type UploadOptions, type UploadProgress, type UploadSession } from '../upload';
import { createSessionStore, fingerprint, loadPrefs, savePrefs, type StoredItem } from './sessions';
import { outputPanel, outputSummary, TYPE_META, type GroupState } from './settings';
import { previewFraming } from './framing';
import { describeOutput, inspectSource, outputError, type SourceInfo } from './output';
import { editTiming, timestamp, type Selection } from './timing';
import { ACTIVE, HOLDS_UPLOAD_SLOT, isStartable, itemPercent, nextUploads, summarize, TERMINAL, type ItemStatus } from './state';

type Item = {
  id: string;
  name: string;
  size: number;
  file?: File;
  fingerprint: string;
  type: MediaType | 'unknown';
  status: ItemStatus;
  reason?: string;
  progress?: UploadProgress;
  options?: UploadOptions;
  draft?: GroupState;
  source?: SourceInfo;
  frameMs?: number;
  trim?: Selection;
  session?: UploadSession;
  jobId?: string;
  token?: string;
  controller?: UploadController;
  tracker?: { stop(): void; cancel(): Promise<void> };
  /** Set for items restored from a previous visit. */
  restored?: boolean;
};

const MEDIA_TYPES: MediaType[] = ['video', 'audio', 'image'];

export function renderConverter(root: HTMLElement, config: AppConfig) {
  const store = createSessionStore();
  const prefs = loadPrefs();
  const states = initialStates(config, prefs);
  const items: Item[] = [];
  const openPreviews = new Set<string>();
  let activeType: MediaType = 'video';
  let focusedId = '';
  let editing: Item | undefined;
  const inspections: Item[] = [];
  let reading = 0;

  function inspectNext() {
    while (reading < 3 && inspections.length) {
      const item = inspections.shift()!;
      if (!item.file || item.type === 'unknown' || !items.includes(item)) continue;
      reading++;
      void inspectSource(item.file, item.type).then((info) => {
        for (const row of items) {
          if (row.file !== item.file) continue;
          row.source = { ...row.source, ...info };
          if (canStart(row)) scheduleRender(row.id);
        }
      }).finally(() => {
        reading--;
        inspectNext();
      });
    }
  }
  const maxBytes = Number(config.settings.max_upload_bytes || 0);
  const configuredConcurrency = Number.parseInt(String(config.settings.max_active_uploads_per_ip || '1'), 10);
  const maxConcurrent = configuredConcurrency > 0 ? configuredConcurrency : 1;
  const retentionHours = Number.parseInt(String(config.settings.finished_file_retention_hours || '0'), 10) || 0;
  const locked = config.settings.public_uploads_enabled === 'false' && !config.auth.user;

  root.innerHTML = `
    <div class="flex min-h-screen flex-col">
      ${appHeader(config)}
      <main id="main" class="flex-1 pb-28 lg:pb-0">
        <div class="wrap py-8 sm:py-10 lg:py-12" id="workspace"></div>
      </main>
      <footer class="border-t border-line/70">
        <div class="wrap flex flex-wrap items-center justify-between gap-3 py-4 text-xs text-faint">
          <span>${maxBytes ? `Up to <span class="num">${humanBytes(maxBytes)}</span> per file · ` : ''}${retentionHours ? `Converted files are kept for <span class="num">${retentionHours}</span> hour${retentionHours === 1 ? '' : 's'} · ` : ''}Interrupted uploads resume where they stopped.</span>
          <button type="button" class="hidden items-center gap-1.5 hover:text-ink sm:inline-flex" data-shortcuts><i data-lucide="keyboard" class="h-3.5 w-3.5"></i>Keyboard shortcuts <span class="kbd">?</span></button>
        </div>
      </footer>
    </div>
    <input id="file-input" class="sr-only" type="file" multiple tabindex="-1" aria-hidden="true" />
    <div class="drag-veil" aria-hidden="true">
      <div class="flex flex-col items-center gap-3 rounded-2xl border-[1.5px] border-dashed border-signal bg-surface px-12 py-10 text-center shadow-pop">
        <i data-lucide="upload" class="h-7 w-7 text-signal"></i>
        <p class="text-lg font-semibold">Drop to add files</p>
      </div>
    </div>
  `;
  activateIcons(root);
  const workspace = root.querySelector<HTMLElement>('#workspace')!;
  const fileInput = root.querySelector<HTMLInputElement>('#file-input')!;

  restore();
  bindGlobal();
  renderAll();
  root.removeAttribute('aria-busy');
  document.querySelector('#app')?.removeAttribute('aria-busy');

  // ------------------------------------------------------------------ data

  function restore() {
    for (const entry of store.list()) {
      const item = fromStored(entry);
      if (!item) {
        store.remove(entry.id);
        continue;
      }
      items.push(item);
      if (item.jobId && (item.status === 'converting' || item.status === 'queued' || item.status === 'finished')) follow(item, entry.phase === 'finished');
    }
  }

  function fromStored(entry: StoredItem): Item | undefined {
    const base: Item = {
      id: entry.id,
      name: entry.name,
      size: entry.size,
      fingerprint: entry.fingerprint,
      type: entry.type,
      status: 'ready',
      options: entry.options,
      session: entry.session,
      jobId: entry.jobId,
      token: entry.token,
      restored: true
    };
    if (entry.jobId) {
      if (entry.phase === 'finished') {
        return { ...base, status: 'finished', progress: { phase: 'finished', uploadPercent: 100, convertPercent: 100, message: 'Done', downloadUrl: entry.downloadUrl, outputSizeBytes: entry.outputSizeBytes, jobId: entry.jobId } };
      }
      if (entry.phase === 'error' || entry.phase === 'canceled') return undefined;
      return { ...base, status: 'converting', progress: { phase: 'converting', uploadPercent: 100, convertPercent: 0, message: 'Reconnecting', jobId: entry.jobId } };
    }
    if (entry.session && entry.phase === 'uploading') return { ...base, status: 'interrupted' };
    return undefined;
  }

  function follow(item: Item, wasFinished: boolean) {
    item.tracker = trackJob(item.jobId!, item.token || '', (progress) => {
      // A finished file that disappeared since the last visit (retention, admin removal) is shown
      // as expired once, rather than vanishing without explanation; it is dropped on the next visit.
      if (wasFinished && progress.phase === 'error' && !progress.expired && /no longer available/i.test(progress.message)) {
        applyProgress(item, { ...progress, expired: true, message: 'Download expired' });
        return;
      }
      applyProgress(item, progress);
    });
  }

  function addFiles(list: FileList | File[]) {
    const files = Array.from(list);
    if (files.length === 0) return;
    if (locked) {
      toast('Sign in to convert files on this server.', 'error');
      return;
    }
    let resumed = 0;
    let duplicates = 0;
    for (const file of files) {
      const fp = fingerprint(file);
      // Restored rows lost their File on reload; picking the same file again picks up where they stopped.
      const orphan = items.find(
        (item) => !item.file && item.fingerprint === fp && item.options && (item.status === 'interrupted' || item.status === 'error' || item.status === 'canceled')
      );
      if (orphan) {
        orphan.file = file;
        orphan.jobId = undefined;
        orphan.token = undefined;
        orphan.status = 'waiting';
        orphan.progress = { phase: 'queued', uploadPercent: 0, convertPercent: 0, message: 'Resuming' };
        resumed += 1;
        continue;
      }
      if (items.some((item) => item.file && item.fingerprint === fp && !TERMINAL.has(item.status))) {
        duplicates += 1;
        continue;
      }
      const type = detectMediaType(file);
      const item: Item = { id: crypto.randomUUID(), name: file.name, size: file.size, file, fingerprint: fp, type, status: 'ready' };
      if (type === 'unknown') {
        item.status = 'unsupported';
        item.reason = 'Unsupported file type';
      } else if (file.size === 0) {
        item.status = 'unsupported';
        item.reason = 'File is empty';
      } else if (maxBytes && file.size > maxBytes) {
        item.status = 'unsupported';
        item.reason = `Larger than ${humanBytes(maxBytes)}`;
      }
      if (canStart(item)) {
        if (extension(file.name) === 'gif' || file.type === 'image/gif') item.source = { silent: true };
        inspections.push(item);
      }
      items.push(item);
    }
    inspectNext();
    if (resumed) toast(`Resuming ${resumed} earlier file${resumed === 1 ? '' : 's'}.`);
    if (duplicates) toast(`${duplicates} file${duplicates === 1 ? ' is' : 's are'} already in the list.`);
    const firstNew = items.find((item) => canStart(item));
    if (firstNew && firstNew.type !== 'unknown' && !presentTypes().includes(activeType)) activeType = firstNew.type as MediaType;
    if (!presentTypes().includes(activeType)) activeType = presentTypes()[0] || 'video';
    renderAll();
    pump();
  }

  function presentTypes(): MediaType[] {
    const present = new Set(items.filter((item) => canStart(item)).map((item) => item.type));
    return MEDIA_TYPES.filter((type) => present.has(type));
  }

  function draftFor(item: Item) {
    return item.draft ?? states[item.type as MediaType];
  }

  function panelState(type: MediaType) {
    return editing?.type === type ? draftFor(editing) : states[type];
  }

  function customize(item: Item, addOutput = false) {
    if (!item.file || item.type === 'unknown') return;
    activeType = item.type;
    const state = draftFor(item);
    if (addOutput) {
      const { name, size, file, fingerprint, type, session, frameMs, trim, source } = item;
      item = { id: crypto.randomUUID(), name, size, file, fingerprint, type, session, frameMs, trim, source, status: 'ready' };
      items.push(item);
    }
    item.draft ??= { ...state, options: { ...state.options } };
    editing = item;
    renderAll();
    const panel = workspace.querySelector<HTMLElement>('#output-title');
    panel?.focus({ preventScroll: true });
    panel?.scrollIntoView({ block: 'nearest' });
  }

  function isStill(item: Item) {
    if (item.type !== 'video') return false;
    const state = draftFor(item);
    return outputCapabilities(item.type, formatById(config.catalog, state.targetFormat), state.options).timing === 'frame';
  }

  function plannedOutput(item: Item): UploadOptions {
    const { targetFormat, preset, options: shared } = draftFor(item);
    const options = { ...shared };
    const { startMs, endMs } = timing(item);
    if (startMs) options.startMs = startMs;
    if (endMs) options.endMs = endMs;
    const format = formatById(config.catalog, targetFormat);
    if (item.source?.silent && format?.mediaType === 'video' && targetFormat !== 'gif') {
      options.mute = true;
      resetInvalidCodecOptions(options, format, 'video');
    }
    return { targetFormat, preset, options };
  }

  function timing(item: Item): Selection {
    return isStill(item) ? { startMs: item.frameMs ?? 0 } : item.trim ?? { startMs: 0 };
  }

  function editItem(item: Item) {
    if (!item.file || !canStart(item)) return;
    const still = isStill(item);
    editTiming(item.file, item.type === 'audio', still, timing(item), (value) => {
      if (still) item.frameMs = value.startMs;
      else item.trim = value;
      renderRow(item.id);
    });
  }

  function startAll() {
    const startable = items.filter((item) => canStart(item));
    if (startable.length === 0) return;
    const plans = startable.map((item) => ({ item, output: plannedOutput(item) }));
    const seen = new Map<File, Set<string>>();
    for (const { item, output } of plans) {
      const error = outputError(config.catalog, item.type as MediaType, output, item.source);
      const values = Object.entries(output.options).filter(([, value]) => value !== '' && value !== false && value !== 0);
      const key = JSON.stringify([output.targetFormat, output.preset, values.sort(([a], [b]) => a.localeCompare(b))]);
      const outputs = seen.get(item.file!) ?? new Set<string>();
      if (error || outputs.has(key)) {
        toast(`${item.name} — ${error || 'Choose different settings for the second output.'}`, 'error');
        customize(item);
        return;
      }
      outputs.add(key);
      seen.set(item.file!, outputs);
    }
    editing = undefined;
    for (const { item, output } of plans) {
      item.options = output;
      item.status = 'waiting';
      item.progress = { phase: 'queued', uploadPercent: 0, convertPercent: 0, message: 'Waiting' };
    }
    renderAll();
    pump();
    focusRow(startable[0].id);
  }

  function pump() {
    const next = nextUploads(view(), maxConcurrent);
    for (const entry of next) {
      const item = items.find((candidate) => candidate.id === entry.id);
      if (!item?.file || !item.options) continue;
      item.status = 'uploading';
      const resumeFrom = item.session;
      item.controller = uploadAndConvert(
        item.file,
        item.options,
        {
          onProgress: (progress) => applyProgress(item, progress),
          onSession: (session) => {
            item.session = session;
            store.upsert({ id: item.id, fingerprint: item.fingerprint, name: item.name, size: item.size, type: item.type, options: item.options!, session, phase: 'uploading' });
          },
          onJob: (jobId, token) => {
            // Sibling outputs can now use the assembled source, even while this job converts.
            for (const other of items) {
              if (other.file === item.file && (other.status === 'waiting' || other.status === 'ready')) other.session = item.session;
            }
            item.jobId = jobId;
            item.token = token;
            store.update(item.id, { jobId, token, phase: 'converting' });
          }
        },
        resumeFrom
      );
    }
  }

  function applyProgress(item: Item, progress: UploadProgress) {
    if (!items.includes(item)) return;
    const previous = item.status;
    item.progress = progress;
    item.status = progress.phase;
    if (progress.phase === 'finished') {
      store.update(item.id, { phase: 'finished', downloadUrl: progress.downloadUrl, outputSizeBytes: progress.outputSizeBytes });
    } else if (progress.phase === 'error' || progress.phase === 'canceled') {
      store.update(item.id, { phase: progress.phase });
    }
    if (TERMINAL.has(item.status)) {
      item.controller = undefined;
      item.tracker = undefined;
    }
    if (previous !== item.status) {
      if (HOLDS_UPLOAD_SLOT.has(previous) && !HOLDS_UPLOAD_SLOT.has(item.status)) queueMicrotask(pump);
      if (item.status === 'finished' && !items.some((other) => ACTIVE.has(other.status))) announceBatchDone();
      scheduleRender('all');
    } else {
      scheduleRender(item.id);
    }
  }

  function announceBatchDone() {
    const done = items.filter((item) => item.status === 'finished').length;
    const failed = items.filter((item) => item.status === 'error').length;
    if (done > 1 || failed) toast(failed ? `${done} done, ${failed} failed.` : `All ${done} files are ready.`, failed ? 'error' : 'info');
  }

  function removeItem(id: string, quiet = false) {
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return;
    const [item] = items.splice(index, 1);
    item.tracker?.stop();
    if (item.controller && ACTIVE.has(item.status)) item.controller.cancel();
    store.remove(id);
    openPreviews.delete(id);
    if (!quiet || HOLDS_UPLOAD_SLOT.has(item.status)) queueMicrotask(pump);
    if (focusedId === id) focusedId = items[Math.min(index, items.length - 1)]?.id || '';
    if (!presentTypes().includes(activeType)) activeType = presentTypes()[0] || 'video';
    renderAll();
    if (!quiet && focusedId) focusRow(focusedId);
  }

  function cancelItem(item: Item) {
    if (item.status === 'waiting') {
      // Not started yet: put it back so it can be converted with different settings.
      item.status = 'ready';
      item.options = undefined;
      item.progress = undefined;
      renderAll();
      return;
    }
    if (item.controller) {
      item.controller.cancel();
      return;
    }
    if (item.tracker) {
      const tracker = item.tracker;
      void tracker
        .cancel()
        .then(() => applyProgress(item, { phase: 'canceled', uploadPercent: 100, convertPercent: item.progress?.convertPercent || 0, message: 'Canceled' }))
        .catch((error) => toast(error instanceof Error ? error.message : 'Could not cancel.', 'error'));
      return;
    }
  }

  function reviseItem(item: Item) {
    if (!item.file || item.type === 'unknown') return;
    if (item.options) {
      const { targetFormat, preset, options } = item.options;
      const { startMs, endMs, ...edits } = options;
      item.draft = { targetFormat, preset, options: edits, advanced: draftFor(item).advanced };
      if (isStill(item)) item.frameMs = Number(startMs || 0);
      else if (startMs || endMs) item.trim = { startMs: Number(startMs || 0), endMs: endMs ? Number(endMs) : undefined };
    }
    if (item.status === 'finished') return customize(item, true);
    store.remove(item.id);
    item.status = 'ready';
    item.options = undefined;
    item.progress = undefined;
    item.jobId = undefined;
    item.token = undefined;
    customize(item);
  }

  function retryItem(item: Item) {
    if (!item.file || !item.options) return;
    // Keep the upload session: the server resumes a partial upload, or reuses its complete copy
    // for a new conversion, and falls back to a fresh upload when it no longer has the file.
    const resumable = item.progress?.failedStage === 'upload' && item.status === 'error' && item.session;
    item.jobId = undefined;
    item.token = undefined;
    item.status = 'waiting';
    item.progress = { phase: 'queued', uploadPercent: 0, convertPercent: 0, message: resumable ? 'Resuming' : 'Waiting' };
    renderAll();
    pump();
  }

  function clearFinished() {
    for (const item of [...items]) {
      if (TERMINAL.has(item.status) || item.status === 'unsupported') {
        items.splice(items.indexOf(item), 1);
        store.remove(item.id);
        openPreviews.delete(item.id);
      }
    }
    if (!presentTypes().includes(activeType)) activeType = presentTypes()[0] || 'video';
    renderAll();
  }

  function downloadAll() {
    const ready = items.filter((item) => item.status === 'finished' && item.progress?.downloadUrl);
    ready.forEach((item, index) => {
      setTimeout(() => void download(item), index * 450);
    });
  }

  /** Check the file still exists first, so an old tab marks it expired instead of saving an error page. */
  async function download(item: Item) {
    const url = item.progress?.downloadUrl;
    if (!url) return;
    if (!item.jobId) return triggerDownload(url);
    try {
      const fresh = await refreshDownload(item.jobId, item.token || '');
      if (fresh.expired) {
        applyProgress(item, { ...item.progress!, phase: 'error', failedStage: 'convert', expired: true, message: 'Download expired', downloadUrl: undefined });
        toast(`${item.name} has expired. Convert it again to get a new copy.`, 'error');
        return;
      }
      triggerDownload(fresh.downloadUrl || url);
    } catch {
      triggerDownload(url);
    }
  }

  function view() {
    return items.map((item) => ({
      id: item.id,
      type: item.type,
      status: item.status,
      uploadPercent: item.progress?.uploadPercent,
      convertPercent: item.progress?.convertPercent,
      sourceFile: item.file,
      hasFile: Boolean(item.file)
    }));
  }

  // ------------------------------------------------------------- rendering

  let pendingAll = false;
  const pendingRows = new Set<string>();
  let frame = 0;
  function scheduleRender(target: 'all' | string) {
    if (target === 'all') pendingAll = true;
    else pendingRows.add(target);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pendingAll) {
        pendingAll = false;
        pendingRows.clear();
        renderAll();
        return;
      }
      pendingRows.forEach((id) => renderRow(id));
      pendingRows.clear();
      renderProgressSummary();
    });
  }

  function renderAll() {
    patch(workspace, items.length === 0 ? emptyView() : workspaceView());
  }

  function renderRow(id: string) {
    const item = items.find((candidate) => candidate.id === id);
    const node = workspace.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
    if (!item || !node) return;
    patch(node, rowInner(item));
    node.setAttribute('aria-label', rowLabel(item));
  }

  function renderProgressSummary() {
    const node = workspace.querySelector<HTMLElement>('#queue-progress');
    if (node) patch(node, progressSummary());
  }

  function emptyView() {
    const formats = (type: MediaType) => formatsFor(config.catalog, type).map((format) => format.id.toUpperCase());
    return `
      <section aria-labelledby="page-title" class="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:grid-rows-[auto_1fr] lg:gap-x-14 lg:gap-y-10 lg:py-8">
        <div>
          <h1 id="page-title" class="display-title max-w-[12ch]">Convert video, audio and images</h1>
          <p class="mt-4 max-w-[42ch] text-muted">Choose your files and an output format. If the upload is interrupted, you can pick up where it stopped.</p>
        </div>
        <div class="flex lg:col-start-2 lg:row-span-2 lg:row-start-1">${locked ? lockedCard() : dropTarget()}</div>
        <dl class="divide-y divide-line self-end border-y border-line">
          ${MEDIA_TYPES.map(
            (type) => `
            <div class="grid grid-cols-[4.25rem_1fr] items-baseline gap-3 py-2.5">
              <dt class="eyebrow">${TYPE_META[type].label}</dt>
              <dd class="font-mono text-[12px] leading-relaxed text-muted">${formats(type).join('&ensp;')}</dd>
            </div>`
          ).join('')}
        </dl>
      </section>`;
  }

  function lockedCard() {
    return `
      <div class="flex flex-1 flex-col items-start justify-center gap-4 border-l-2 border-line-strong py-6 pl-6">
        <i data-lucide="lock" class="h-5 w-5 text-muted"></i>
        <div>
          <h2 class="font-semibold">Sign in to convert files</h2>
          <p class="mt-0.5 text-sm text-muted">This server only accepts uploads from signed-in accounts.</p>
        </div>
        <a class="btn btn-primary" href="/login?next=/"><i data-lucide="log-in"></i>Sign in</a>
      </div>`;
  }

  function dropTarget() {
    return `
      <button type="button" class="drop min-h-[200px] flex-1 gap-3 px-5 py-10 lg:min-h-[380px]" data-browse data-drop data-focus="drop-large">
        <span class="grid h-12 w-12 place-items-center rounded-full bg-signal-ink text-canvas"><i data-lucide="arrow-up" class="h-5 w-5"></i></span>
        <span class="mt-1 text-lg font-semibold">Drop files here or <span class="text-signal-ink underline decoration-signal/40 underline-offset-4">browse</span></span>
        <span class="hidden items-center gap-1.5 text-[13px] text-muted sm:flex">or paste with <span class="kbd">${modKey}</span><span class="kbd">V</span></span>
      </button>`;
  }

  function workspaceView() {
    const summary = summarize(view());
    const types = presentTypes();
    const outputType = types.includes(activeType) ? activeType : types[0];
    const showOutput = Boolean(outputType);
    if (showOutput) activeType = outputType;
    if (editing && (!items.includes(editing) || !canStart(editing) || editing.type !== activeType)) editing = undefined;
    const group = items.filter((item) => item.type === outputType && canStart(item));
    const silent = editing ? editing.source?.silent : group.every((item) => item.source?.silent);
    const customCount = group.filter((item) => item.draft).length;
    return `
      <div class="grid gap-8 ${showOutput ? 'lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start lg:gap-10' : ''}">
        <section class="min-w-0" aria-labelledby="queue-title">
          <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line-strong pb-3">
            <div class="flex items-baseline gap-2">
              <h1 id="queue-title" class="section-title">Files</h1>
              <span class="num text-sm text-faint">${items.length}</span>
            </div>
            <div class="flex flex-wrap items-center gap-1">
              ${summary.finished > 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-download-all><i data-lucide="download"></i>Download all</button>` : ''}
              ${summary.finished + summary.failed + summary.canceled + summary.unsupported > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-clear-finished>Clear finished</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-browse data-focus="add-files"><i data-lucide="plus"></i>Add files</button>
            </div>
          </header>
          <div id="queue-progress" aria-live="polite">${progressSummary()}</div>
          ${notices(summary)}
          <ul id="queue" class="divide-y divide-line border-b border-line" aria-label="Files to convert">
            ${items.map((item) => row(item)).join('')}
          </ul>
        </section>
        ${showOutput ? `
        <aside class="min-w-0 lg:sticky lg:top-6 lg:border-l lg:border-line lg:pl-7" aria-labelledby="output-title">
          <h2 id="output-title" tabindex="-1" class="section-title outline-none">Output</h2>
          <div class="mt-4" id="output-panel">
            ${outputPanel({ config, types: types.map((type) => ({ type, count: summary.readyByType[type] })), active: outputType, state: panelState(outputType), scope: editing, silent, customCount })}
          </div>
          <div class="mt-6 hidden lg:block">
            ${convertButton(summary.ready, 'convert-desktop')}
          </div>
        </aside>` : ''}
      </div>
      ${showOutput ? `<div class="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-canvas px-4 py-3 lg:hidden">
        ${convertButton(summary.ready, 'convert-mobile')}
      </div>` : ''}`;
  }

  function convertButton(ready: number, focusKey: string) {
    const sources = new Set(items.filter(canStart).map((item) => item.file));
    const noun = sources.size < ready ? 'outputs' : ready === 1 ? 'file' : 'files';
    return `
      <button type="button" class="btn btn-primary btn-lg w-full" data-start data-focus="${focusKey}" aria-keyshortcuts="${modKey === '⌘' ? 'Meta' : 'Control'}+Enter">
        <i data-lucide="arrow-right-left"></i>
        Convert ${ready} ${noun}
      </button>`;
  }

  function progressSummary() {
    const summary = summarize(view());
    if (summary.active === 0) return '';
    const parts = [`${summary.active} in progress`];
    if (summary.finished) parts.push(`${summary.finished} done`);
    if (summary.failed) parts.push(`${summary.failed} failed`);
    return `
      <div class="flex items-center gap-3 border-b border-line py-3 text-[13px]">
        <span class="text-muted">${parts.join(' · ')}</span>
        <div class="meter flex-1" role="progressbar" aria-label="Overall progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${summary.percent}"><span style="width:${summary.percent}%"></span></div>
        <span class="num text-xs text-muted">${summary.percent}%</span>
      </div>`;
  }

  function notices(summary: ReturnType<typeof summarize>) {
    const blocks: string[] = [];
    if (summary.interrupted) {
      blocks.push(`
        <div class="notice notice-warn my-3">
          <i data-lucide="rotate-ccw"></i>
          <div class="flex-1">
            <p class="font-medium">${summary.interrupted} upload${summary.interrupted === 1 ? ' was' : 's were'} interrupted</p>
            <p class="mt-0.5 opacity-90">Select the same file${summary.interrupted === 1 ? '' : 's'} again to continue from where ${summary.interrupted === 1 ? 'it' : 'they'} stopped.</p>
          </div>
          <button type="button" class="btn btn-secondary btn-sm self-center" data-browse>Select files</button>
        </div>`);
    }
    return blocks.join('');
  }

  function row(item: Item) {
    const tabIndex = (focusedId ? item.id === focusedId : item === items[0]) ? 0 : -1;
    return `<li data-row="${escapeHTML(item.id)}" data-focus="row-${escapeHTML(item.id)}" tabindex="${tabIndex}" class="${editing === item ? 'bg-sunken/60 shadow-[inset_2px_0_0_rgb(var(--signal))]' : ''} px-1 py-3.5 outline-none focus-visible:bg-sunken/50 focus-visible:shadow-[inset_2px_0_0_rgb(var(--signal))] sm:px-2" aria-label="${escapeHTML(rowLabel(item))}">${rowInner(item)}</li>`;
  }

  function rowLabel(item: Item) {
    return `${item.name}, ${statusText(item)}`;
  }

  function statusText(item: Item) {
    const p = item.progress;
    switch (item.status) {
      case 'ready':
        return item.file ? 'ready' : 'file needed';
      case 'unsupported':
        return item.reason || 'not supported';
      case 'waiting':
        return 'waiting';
      case 'uploading':
        return `uploading ${p?.uploadPercent ?? 0}%`;
      case 'paused':
        return `paused at ${p?.uploadPercent ?? 0}%`;
      case 'queued':
        return p?.queuePosition ? `in queue, position ${p.queuePosition}` : 'in queue';
      case 'converting':
        return `converting ${p?.convertPercent ?? 0}%`;
      case 'finished':
        return 'done';
      case 'error':
        return p?.expired ? 'expired' : `failed: ${p?.message || 'unknown error'}`;
      case 'canceled':
        return 'canceled';
      case 'interrupted':
        return 'interrupted, select the file again to resume';
      default:
        return item.status;
    }
  }

  function outputActions(item: Item) {
    if (!canStart(item)) return '';
    const id = escapeHTML(item.id);
    const name = escapeHTML(item.name);
    const still = isStill(item);
    const timed = item.type === 'video' || item.type === 'audio';
    const edits = draftFor(item).options;
    const showFraming = item.type === 'image' || (item.type === 'video' && !item.source?.silent && (still || edits.crop || edits.rotation || edits.mirror));
    return `
      <div class="ml-8 mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] sm:ml-9 sm:gap-x-5">
        ${timed ? `<button type="button" class="inline-flex min-h-8 items-center gap-1.5 font-medium text-signal-ink hover:underline" data-timing="${id}" data-focus="timing-${id}">
          <i class="h-3.5 w-3.5" data-lucide="${still ? 'image' : 'timer'}"></i>${still ? 'Choose frame' : 'Trim'}
        </button>` : ''}
        ${showFraming ? `<button type="button" class="inline-flex min-h-8 items-center gap-1.5 font-medium text-signal-ink hover:underline" data-framing="${id}" data-focus="framing-${id}">
          <i class="h-3.5 w-3.5" data-lucide="eye"></i>Preview
        </button>` : ''}
        <button type="button" class="inline-flex min-h-8 items-center gap-1.5 font-medium hover:underline ${item.draft ? 'text-signal-ink' : 'text-muted'}" data-customize="${id}" aria-pressed="${editing === item}" aria-label="Customize output for ${name}">
          <i class="h-3.5 w-3.5" data-lucide="sliders-horizontal"></i>${item.draft ? 'Custom settings' : 'Customize'}
        </button>
        <button type="button" class="inline-flex min-h-8 items-center gap-1.5 font-medium text-muted hover:underline" data-add-output="${id}" aria-label="Add another output for ${name}">
          <i class="h-3.5 w-3.5" data-lucide="plus"></i>Add output
        </button>
      </div>`;
  }

  function rowInner(item: Item) {
    const meta = item.type === 'unknown' ? null : TYPE_META[item.type];
    const p = item.progress;
    const output = canStart(item) ? plannedOutput(item) : item.options;
    const type = item.type as MediaType;
    const target = output ? outputSummary(config, output, type) : '';
    const error = output && canStart(item) ? outputError(config.catalog, type, output, item.source) : '';
    const description = output ? describeOutput(config.catalog, type, output, item.source) : '';
    const source = item.source;
    const percent = Math.round(itemPercent({ status: item.status, uploadPercent: p?.uploadPercent, convertPercent: p?.convertPercent }));
    const showMeter = ['uploading', 'paused', 'queued', 'converting', 'waiting'].includes(item.status);
    return `
      <div class="flex items-start gap-2 sm:gap-3">
        <span class="mt-0.5 grid h-6 w-6 shrink-0 place-items-center text-muted">
          <i data-lucide="${meta?.fileIcon || 'file-question'}" class="h-[18px] w-[18px]"></i>
        </span>
        <div class="min-w-0 flex-1">
          <p class="truncate text-[15px] font-medium" title="${escapeHTML(item.name)}">${escapeHTML(item.name)}</p>
          <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
            ${statusChip(item)}
            ${source?.width && source?.height ? `<span class="num text-xs">${source.width} × ${source.height}</span>` : ''}
            ${source?.durationMs ? `<span class="num text-xs">${timestamp(source.durationMs)}</span>` : ''}
            <span class="num text-xs">${humanBytes(item.size)}${item.status === 'finished' && p?.outputSizeBytes ? `<span class="text-faint"> → </span>${humanBytes(p.outputSizeBytes)}` : ''}</span>
            ${target ? `<span class="text-xs text-faint sm:hidden">${targetHTML(target)}</span>` : ''}
            ${item.status === 'finished' && p?.expiresAt ? expiryNote(p.expiresAt) : ''}
          </div>
        </div>
        ${target ? `<span class="mt-0.5 hidden w-32 shrink-0 items-baseline justify-end gap-1.5 text-xs text-faint sm:flex" aria-hidden="true"><i data-lucide="arrow-right" class="h-3 w-3 self-center"></i>${targetHTML(target)}</span>` : ''}
        <div class="flex shrink-0 items-center gap-0.5">${actions(item)}</div>
      </div>
      ${error || description ? `<p class="ml-8 mt-1.5 text-xs leading-relaxed sm:ml-9 ${error ? 'text-danger' : 'text-muted'}">${escapeHTML(error || description)}</p>` : ''}
      ${outputActions(item)}
      ${
        showMeter
          ? `
        <div class="mt-3 flex items-center gap-3 pl-8 sm:pl-9">
          <div class="meter ${item.status === 'paused' ? 'is-paused' : ''} ${item.status === 'waiting' || (item.status === 'queued' && !p?.convertPercent) || (item.status === 'uploading' && !p?.pausable && !p?.uploadPercent) ? 'is-indeterminate' : ''}" role="progressbar" aria-label="${escapeHTML(item.name)} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
            <span style="width:${percent}%"></span>
          </div>
          <span class="num min-w-[5.5rem] max-w-[55%] shrink-0 truncate text-right text-xs text-faint">${escapeHTML(progressDetail(item))}</span>
        </div>`
          : ''
      }
      ${item.status === 'error' && p?.message ? `<p class="mt-2 pl-8 text-[13px] text-danger sm:pl-9">${escapeHTML(errorHint(item))}</p>` : ''}
      ${item.status === 'finished' && openPreviews.has(item.id) ? preview(item) : ''}`;
  }

  /** "MP4 · Balanced" with the format set as a code-like tag. */
  function targetHTML(summary: string) {
    const [format, ...rest] = summary.split(' · ');
    return `<span class="fmt-tag">${escapeHTML(format)}</span>${rest.length ? ` <span>${escapeHTML(rest.join(' · '))}</span>` : ''}`;
  }

  function progressDetail(item: Item) {
    const p = item.progress;
    if (!p) return '';
    if (p.reconnecting) return 'Reconnecting…';
    if (item.status === 'uploading') {
      if (!p.pausable) return p.message;
      const parts = [];
      if (p.bytesPerSecond) parts.push(`${humanBytes(p.bytesPerSecond)}/s`);
      if (p.etaSeconds && p.etaSeconds > 1) parts.push(formatDuration(p.etaSeconds));
      return parts.join(' · ') || `${p.uploadPercent}%`;
    }
    if (item.status === 'paused') return `${p.uploadPercent}% sent`;
    if (item.status === 'converting') return `${p.convertPercent}%`;
    if (item.status === 'queued') return p.queuePosition ? `#${p.queuePosition} in line` : 'Starting';
    return '';
  }

  function errorHint(item: Item) {
    if (item.progress?.expired) {
      const kept = retentionHours ? ` after ${retentionHours} hour${retentionHours === 1 ? '' : 's'}` : '';
      return `The converted file was deleted${kept}. ${item.file ? 'Retry to convert it again.' : 'Add the file again to get a new copy.'}`;
    }
    const message = item.progress?.message || 'Failed';
    if (!item.file) return `${message}. Select the file again to retry.`;
    return message;
  }

  function expiryNote(expiresAt: string) {
    const at = new Date(expiresAt);
    if (Number.isNaN(at.getTime())) return '';
    const sameDay = at.toDateString() === new Date().toDateString();
    const label = at.toLocaleString(undefined, sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    return `<span class="text-xs text-faint" title="${escapeHTML(at.toLocaleString())}">Kept until ${escapeHTML(label)}</span>`;
  }

  function statusChip(item: Item) {
    const p = item.progress;
    switch (item.status) {
      case 'unsupported':
        return `<span class="chip chip-warn">${escapeHTML(item.reason || 'Not supported')}</span>`;
      case 'waiting':
        return `<span class="chip">Waiting</span>`;
      case 'uploading':
        if (!p?.pausable && !p?.uploadPercent) return `<span class="chip">Waiting</span>`;
        return `<span class="chip chip-signal chip-dot">${p?.reconnecting ? 'Reconnecting' : `Uploading <span class="num">${p?.uploadPercent ?? 0}%</span>`}</span>`;
      case 'paused':
        return `<span class="chip">Paused</span>`;
      case 'queued':
        return `<span class="chip chip-signal">In queue</span>`;
      case 'converting':
        return `<span class="chip chip-signal chip-dot">Converting <span class="num">${p?.convertPercent ?? 0}%</span></span>`;
      case 'finished':
        return `<span class="chip chip-ok"><i data-lucide="circle-check" class="h-3.5 w-3.5"></i>Done</span>`;
      case 'error':
        return p?.expired ? `<span class="chip chip-warn">Expired</span>` : `<span class="chip chip-danger">Failed</span>`;
      case 'canceled':
        return `<span class="chip">Canceled</span>`;
      case 'interrupted':
        return `<span class="chip chip-warn">Interrupted</span>`;
      default:
        return item.file ? '' : `<span class="chip chip-warn">File needed</span>`;
    }
  }

  function actions(item: Item) {
    const id = escapeHTML(item.id);
    const name = escapeHTML(item.name);
    const remove = `<button type="button" class="icon-btn is-danger" data-remove="${id}" data-focus="remove-${id}" aria-label="Remove ${name}" title="Remove"><i data-lucide="x"></i></button>`;
    const revise = item.file && item.type !== 'unknown'
      ? `<button type="button" class="icon-btn" data-revise="${id}" title="Change settings" aria-label="Change settings for ${name}"><i data-lucide="pencil"></i></button>`
      : '';
    const cancel = `<button type="button" class="icon-btn is-danger" data-cancel="${id}" data-focus="cancel-${id}" aria-label="Cancel ${name}" title="Cancel"><i data-lucide="circle-x"></i></button>`;
    switch (item.status) {
      case 'uploading':
        if (!item.progress?.pausable) return cancel;
        return `<button type="button" class="icon-btn" data-pause="${id}" data-focus="toggle-${id}" aria-label="Pause ${name}" title="Pause"><i data-lucide="pause"></i></button>${cancel}`;
      case 'paused':
        return `<button type="button" class="icon-btn text-ink" data-resume="${id}" data-focus="toggle-${id}" aria-label="Resume ${name}" title="Resume"><i data-lucide="play"></i></button>${cancel}`;
      case 'waiting':
      case 'queued':
      case 'converting':
        return cancel;
      case 'finished': {
        const url = item.progress?.downloadUrl || '';
        const canPreview = Boolean(previewKind(item));
        return `
          ${revise}
          ${canPreview ? `<button type="button" class="icon-btn ${openPreviews.has(item.id) ? 'text-signal-ink' : ''}" data-preview="${id}" data-focus="preview-${id}" aria-expanded="${openPreviews.has(item.id)}" aria-label="Preview ${name}" title="Preview"><i data-lucide="eye"></i></button>` : ''}
          <a class="btn btn-ghost btn-sm text-signal-ink" href="${escapeHTML(url)}" download data-focus="download-${id}" data-download="${id}" aria-label="Download ${name}"><i data-lucide="download"></i><span class="hidden sm:inline">Download</span></a>
          <button type="button" class="icon-btn" data-remove="${id}" data-focus="remove-${id}" aria-label="Remove ${name} from list" title="Remove from list"><i data-lucide="x"></i></button>`;
      }
      case 'error':
      case 'canceled':
        return item.file && item.options
          ? `${revise}<button type="button" class="btn btn-secondary btn-sm" data-retry="${id}" data-focus="retry-${id}"><i data-lucide="rotate-cw"></i>${item.progress?.expired ? 'Convert again' : item.progress?.failedStage === 'upload' && item.session && item.status === 'error' ? 'Resume' : 'Retry'}</button>${remove}`
          : remove;
      case 'interrupted':
        return `<button type="button" class="btn btn-secondary btn-sm" data-browse data-focus="pick-${id}"><i data-lucide="folder-open"></i>Select file</button>${remove}`;
      default:
        return remove;
    }
  }

  function previewKind(item: Item): 'video' | 'audio' | 'image' | '' {
    const format = formatById(config.catalog, item.options?.targetFormat || '');
    if (!format) return '';
    if (format.id === 'gif') return 'image';
    if (format.mediaType === 'audio') return 'audio';
    if (format.mediaType === 'image') return ['jpg', 'jpeg', 'png', 'webp', 'bmp'].includes(format.id) ? 'image' : '';
    if (format.mediaType === 'video') return ['mp4', 'webm', 'mov'].includes(format.id) ? 'video' : '';
    return '';
  }

  function preview(item: Item) {
    const url = escapeHTML(item.progress?.downloadUrl || '');
    const kind = previewKind(item);
    const body =
      kind === 'audio'
        ? `<audio class="w-full" controls preload="metadata" src="${url}"></audio>`
        : kind === 'video'
          ? `<video class="max-h-80 w-full rounded-md bg-black" controls preload="metadata" src="${url}"></video>`
          : `<img class="max-h-80 rounded-md object-contain" src="${url}" alt="Converted ${escapeHTML(item.name)}" />`;
    return `<div class="ml-8 mt-3 sm:ml-9">${body}</div>`;
  }

  // --------------------------------------------------------------- events

  function bindGlobal() {
    root.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('button, a');
      if (!target) return;
      const data = target.dataset;
      if ('browse' in data) {
        fileInput.click();
        return;
      }
      if ('batch' in data || data.inherit) {
        if (editing && data.inherit === editing.id) editing.draft = undefined;
        editing = undefined;
        renderAll();
        return;
      }
      if ('resetOptions' in data) {
        const state = panelState(activeType);
        state.options = state.options.stillFrame ? { stillFrame: true } : isAnimation(activeType, state.targetFormat) ? { loop: true } : {};
        renderAll();
        return;
      }
      if ('start' in data) return startAll();
      if ('downloadAll' in data) return downloadAll();
      if ('clearFinished' in data) return clearFinished();
      if ('shortcuts' in data) return showShortcuts();
      if ('logout' in data) return;
      const plainClick = !(event as MouseEvent).metaKey && !(event as MouseEvent).ctrlKey && !(event as MouseEvent).shiftKey && !(event as MouseEvent).altKey;
      if (data.download && plainClick) event.preventDefault();
      const item = items.find((candidate) => candidate.id === (data.remove || data.cancel || data.pause || data.resume || data.retry || data.preview || data.download || data.timing || data.revise || data.customize || data.addOutput || data.framing));
      if (!item) return;
      focusedId = item.id;
      if (data.customize || data.addOutput) customize(item, Boolean(data.addOutput));
      else if (data.remove) removeItem(item.id);
      else if (data.cancel) cancelItem(item);
      else if (data.pause) item.controller?.pause();
      else if (data.resume) item.controller?.resume();
      else if (data.retry) retryItem(item);
      else if (data.timing) editItem(item);
      else if (data.framing && item.file) previewFraming(item.file, item.type === 'video', plannedOutput(item).options);
      else if (data.revise) reviseItem(item);
      else if (data.download && plainClick) void download(item);
      else if (data.preview) {
        if (openPreviews.has(item.id)) openPreviews.delete(item.id);
        else openPreviews.add(item.id);
        renderRow(item.id);
      }
    });

    // A full panel re-render on blur would remove the button the user just clicked.
    workspace.addEventListener('input', (event) => {
      const input = event.target as HTMLInputElement;
      if (input.type !== 'number' || !input.dataset.option) return;
      const key = input.dataset.option.split(':')[1];
      const state = panelState(activeType);
      if (input.value === '' && !input.validity.badInput) delete state.options[key];
      else state.options[key] = input.valueAsNumber;
      const message = outputError(config.catalog, activeType, state);
      const alert = workspace.querySelector<HTMLElement>('[data-option-error]')!;
      alert.textContent = message;
      alert.hidden = !message;
      for (const item of items) {
        if (canStart(item) && draftFor(item) === state) scheduleRender(item.id);
      }
    });

    workspace.addEventListener('change', (event) => {
      const input = event.target as HTMLInputElement | HTMLSelectElement;
      if (input.dataset.settingsType !== undefined) {
        editing = undefined;
        activeType = input.value as MediaType;
        renderAll();
        return;
      }
      const state = panelState(activeType);
      // The browser dispatches details.toggle asynchronously. A quick change can
      // replace the panel before that event reaches the workspace.
      state.advanced = workspace.querySelector<HTMLDetailsElement>('[data-advanced]')?.open ?? false;
      const options = state.options;
      if (input.type === 'number') return;
      if (input.dataset.webpMode !== undefined) {
        options.stillFrame = input.value === 'still';
      } else if (input.dataset.setFormat) {
        state.targetFormat = input.value;
      } else if (input.dataset.preset) {
        state.preset = input.value;
      } else if (input.dataset.option) {
        const [, key] = input.dataset.option.split(':');
        if (input instanceof HTMLInputElement && input.type === 'checkbox') options[key] = input.checked;
        else if (input.dataset.numeric !== undefined) {
          if (key === 'maxHeight') options.originalSize = input.value === 'original';
          if (input.value === '' || input.value === 'original') delete options[key];
          else options[key] = Number(input.value);
        } else options[key] = input.value;
      } else return;
      resetInvalidCodecOptions(options, formatById(config.catalog, state.targetFormat), activeType);
      if (!editing) rememberPrefs();
      renderAll();
    });

    workspace.addEventListener(
      'toggle',
      (event) => {
        const details = event.target as HTMLDetailsElement;
        if (details.isConnected && details.dataset?.advanced) panelState(details.dataset.advanced as MediaType).advanced = details.open;
      },
      true
    );

    workspace.addEventListener('keydown', (event) => {
      const rowNode = (event.target as HTMLElement).closest<HTMLElement>('[data-row]');
      if (!rowNode || event.target !== rowNode) return;
      const item = items.find((candidate) => candidate.id === rowNode.dataset.row);
      if (!item) return;
      const index = items.indexOf(item);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        const nextIndex =
          event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : Math.min(items.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)));
        focusRow(items[nextIndex].id);
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        if (ACTIVE.has(item.status)) cancelItem(item);
        else removeItem(item.id);
      } else if (event.key === ' ') {
        event.preventDefault();
        if (item.status === 'uploading') item.controller?.pause();
        else if (item.status === 'paused') item.controller?.resume();
      } else if (event.key === 'Enter') {
        if (item.status === 'finished' && item.progress?.downloadUrl) void download(item);
        else if ((item.status === 'error' || item.status === 'canceled') && item.file) retryItem(item);
      }
    });

    workspace.addEventListener('focusin', (event) => {
      const rowNode = (event.target as HTMLElement).closest<HTMLElement>('[data-row]');
      if (!rowNode) return;
      focusedId = rowNode.dataset.row || '';
      workspace.querySelectorAll<HTMLElement>('[data-row]').forEach((node) => {
        node.tabIndex = node === rowNode ? 0 : -1;
      });
    });

    fileInput.addEventListener('change', () => {
      if (fileInput.files) addFiles(fileInput.files);
      fileInput.value = '';
    });

    let dragDepth = 0;
    const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types || []).includes('Files');
    window.addEventListener('dragenter', (event) => {
      if (!hasFiles(event) || locked) return;
      dragDepth += 1;
      document.body.classList.add('is-dragging');
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) document.body.classList.remove('is-dragging');
    });
    window.addEventListener('dragover', (event) => {
      if (hasFiles(event)) event.preventDefault();
    });
    window.addEventListener('drop', (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth = 0;
      document.body.classList.remove('is-dragging');
      if (event.dataTransfer?.files) addFiles(event.dataTransfer.files);
    });

    document.addEventListener('paste', (event) => {
      if (isTypingTarget(event.target)) return;
      const files = event.clipboardData?.files;
      if (files && files.length) {
        event.preventDefault();
        addFiles(files);
      }
    });

    document.addEventListener('keydown', (event) => {
      if (isModalOpen()) return;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        if (!locked) fileInput.click();
      } else if (mod && event.key === 'Enter') {
        event.preventDefault();
        startAll();
      } else if (event.key === '?' && !isTypingTarget(event.target)) {
        event.preventDefault();
        showShortcuts();
      }
    });

    window.addEventListener('beforeunload', (event) => {
      if (items.some((item) => item.status === 'uploading' || item.status === 'paused' || item.status === 'waiting')) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
  }

  function focusRow(id: string) {
    const node = workspace.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
    if (!node) return;
    focusedId = id;
    workspace.querySelectorAll<HTMLElement>('[data-row]').forEach((other) => {
      other.tabIndex = other === node ? 0 : -1;
    });
    node.focus();
  }

  function rememberPrefs() {
    const next = loadPrefs();
    MEDIA_TYPES.forEach((type) => {
      next[type] = { targetFormat: states[type].targetFormat, preset: states[type].preset };
    });
    savePrefs(next);
  }

  function showShortcuts() {
    const rowKey = (keys: string[], label: string) => `
      <div class="flex items-center justify-between gap-4 py-2">
        <dt class="text-sm text-muted">${label}</dt>
        <dd class="flex shrink-0 gap-1">${keys.map((key) => `<span class="kbd">${key}</span>`).join('')}</dd>
      </div>`;
    openModal({
      title: 'Keyboard shortcuts',
      body: `
        <dl class="divide-y divide-line">
          ${rowKey([modKey, 'O'], 'Add files')}
          ${rowKey([modKey, 'V'], 'Paste files')}
          ${rowKey([modKey, '↵'], 'Convert ready files')}
          ${rowKey(['↑', '↓'], 'Move between files')}
          ${rowKey(['Space'], 'Pause or resume upload')}
          ${rowKey(['↵'], 'Download, or retry a failed file')}
          ${rowKey(['Del'], 'Cancel or remove file')}
          ${rowKey(['Esc'], 'Close dialog')}
        </dl>`
    });
  }

  return {
    dispose() {
      closeModal();
    }
  };
}

function initialStates(config: AppConfig, prefs: ReturnType<typeof loadPrefs>): Record<MediaType, GroupState> {
  const build = (type: MediaType): GroupState => {
    const formats = formatsFor(config.catalog, type);
    const remembered = prefs[type];
    const fallback = formats.find((format) => format.mediaType === type)?.id || formats[0]?.id || 'mp4';
    const targetFormat = remembered && formats.some((format) => format.id === remembered.targetFormat) ? remembered.targetFormat : fallback;
    const preset = remembered && config.catalog.presets.includes(remembered.preset) ? remembered.preset : config.catalog.presets.includes('balanced') ? 'balanced' : config.catalog.presets[0] || 'balanced';
    return { targetFormat, preset, advanced: false, options: isAnimation(type, targetFormat) ? { loop: true } : {} };
  };
  return { video: build('video'), audio: build('audio'), image: build('image') };
}

function canStart(item: Item) {
  return isStartable({ ...item, hasFile: Boolean(item.file) });
}

function triggerDownload(url: string) {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = '';
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

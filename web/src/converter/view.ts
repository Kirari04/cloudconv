import type { AppConfig } from '../api';
import {
  audioCodecSupportsBitrate,
  detectMediaType,
  formatById,
  formatsFor,
  humanBytes,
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
  const maxBytes = Number(config.settings.max_upload_bytes || 0);
  const configuredConcurrency = Number.parseInt(String(config.settings.max_active_uploads_per_ip || '1'), 10);
  const maxConcurrent = configuredConcurrency > 0 ? configuredConcurrency : 1;
  const retentionHours = Number.parseInt(String(config.settings.finished_file_retention_hours || '0'), 10) || 0;
  const locked = config.settings.public_uploads_enabled === 'false' && !config.auth.user;

  root.innerHTML = `
    <div class="flex min-h-screen flex-col">
      ${appHeader(config)}
      <main id="main" class="flex-1 pb-28 lg:pb-0">
        <div class="wrap py-8 sm:py-10" id="workspace"></div>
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
      items.push(item);
    }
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
    if (present.size === 0) items.forEach((item) => item.type !== 'unknown' && present.add(item.type));
    return MEDIA_TYPES.filter((type) => present.has(type));
  }

  function startAll() {
    const startable = items.filter((item) => canStart(item));
    if (startable.length === 0) return;
    for (const item of startable) {
      const state = states[item.type as MediaType];
      item.options = { targetFormat: state.targetFormat, preset: state.preset, options: { ...state.options } };
      item.status = 'waiting';
      item.progress = { phase: 'queued', uploadPercent: 0, convertPercent: 0, message: 'Waiting' };
    }
    renderAll();
    pump();
    workspace.querySelector<HTMLElement>(`[data-row="${startable[0].id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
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
      <section class="mx-auto max-w-3xl" aria-labelledby="page-title">
        <h1 id="page-title" class="text-balance text-3xl font-semibold tracking-tight sm:text-[40px] sm:leading-[1.1]">Convert video, audio and images</h1>
        <p class="mt-3 max-w-xl text-muted">Pick files, choose an output format, download the result. Large files upload in chunks and resume after interruptions.</p>
        <div class="mt-8">
          ${locked ? lockedCard() : dropTarget(true)}
        </div>
        <dl class="mt-8 grid gap-px overflow-hidden rounded-card border border-line bg-line sm:grid-cols-3">
          ${MEDIA_TYPES.map(
            (type) => `
            <div class="bg-surface px-4 py-3.5">
              <dt class="flex items-center gap-2 text-sm font-medium"><span class="h-1.5 w-1.5 rounded-full ${TYPE_META[type].dot}"></span>${TYPE_META[type].label} to</dt>
              <dd class="mt-1.5 font-mono text-xs leading-relaxed text-muted">${formats(type).join(' ')}</dd>
            </div>`
          ).join('')}
        </dl>
      </section>`;
  }

  function lockedCard() {
    return `
      <div class="card flex flex-col items-start gap-4 p-6 sm:flex-row sm:items-center">
        <span class="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-sunken text-muted"><i data-lucide="lock" class="h-5 w-5"></i></span>
        <div class="min-w-0 flex-1">
          <h2 class="font-semibold">Sign in to convert files</h2>
          <p class="mt-0.5 text-sm text-muted">This server only accepts uploads from signed-in accounts.</p>
        </div>
        <a class="btn btn-primary" href="/login?next=/"><i data-lucide="log-in"></i>Sign in</a>
      </div>`;
  }

  function dropTarget(large: boolean) {
    if (large) {
      return `
        <button type="button" class="drop min-h-[260px] gap-4 px-6 py-12" data-browse data-drop data-focus="drop-large">
          <span class="grid h-14 w-14 place-items-center rounded-2xl bg-ink text-on-ink"><i data-lucide="upload" class="h-6 w-6"></i></span>
          <span class="block">
            <span class="block text-lg font-semibold">Drop files here or <span class="text-signal-ink underline decoration-signal/40 underline-offset-4">browse</span></span>
            <span class="mt-1 block text-sm text-muted">Add as many as you like. You can also paste with <span class="kbd">${modKey}</span> <span class="kbd">V</span></span>
          </span>
        </button>`;
    }
    return `
      <button type="button" class="drop flex-row gap-2 px-4 py-3 text-sm font-medium text-muted" data-browse data-drop data-focus="drop-small">
        <i data-lucide="plus" class="h-4 w-4"></i>Add files <span class="hidden text-faint sm:inline">or drop them anywhere</span>
      </button>`;
  }

  function workspaceView() {
    const summary = summarize(view());
    const types = presentTypes();
    const step = summary.active > 0 ? 3 : summary.ready > 0 ? 2 : summary.finished > 0 ? 4 : 1;
    return `
      <ol class="mb-6 flex flex-wrap items-center gap-x-2 gap-y-2 text-sm" aria-label="Progress">
        ${stepMarker(1, 'Add files', step)}
        <li aria-hidden="true" class="h-px w-6 bg-line-strong"></li>
        ${stepMarker(2, 'Choose output', step)}
        <li aria-hidden="true" class="h-px w-6 bg-line-strong"></li>
        ${stepMarker(3, 'Convert & download', step)}
      </ol>
      <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <section class="card overflow-hidden" aria-labelledby="queue-title">
          <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
            <div class="flex items-baseline gap-2">
              <h2 id="queue-title" class="font-semibold">Files</h2>
              <span class="num text-sm text-faint">${items.length}</span>
            </div>
            <div class="flex flex-wrap items-center gap-1">
              ${summary.finished > 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-download-all><i data-lucide="download"></i>Download all</button>` : ''}
              ${summary.finished + summary.failed + summary.canceled + summary.unsupported > 0 ? `<button type="button" class="btn btn-ghost btn-sm" data-clear-finished><i data-lucide="list-checks"></i>Clear finished</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-browse data-focus="add-files"><i data-lucide="plus"></i>Add</button>
            </div>
          </header>
          <div id="queue-progress" aria-live="polite">${progressSummary()}</div>
          ${notices(summary)}
          <ul id="queue" class="divide-y divide-line" aria-label="Files to convert">
            ${items.map((item) => row(item)).join('')}
          </ul>
          <div class="border-t border-line p-3">${dropTarget(false)}</div>
        </section>
        <aside class="card lg:sticky lg:top-6" aria-labelledby="output-title">
          <header class="flex items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
            <h2 id="output-title" class="font-semibold">Output</h2>
            ${types.length && summary.ready === 0 ? `<span class="text-xs text-faint">For the next files you add</span>` : ''}
          </header>
          <div class="px-4 py-4 sm:px-5" id="output-panel">
            ${types.length ? outputPanel({ config, types: types.map((type) => ({ type, count: summary.readyByType[type] || items.filter((item) => item.type === type).length })), active: activeType, state: states[activeType] }) : `<p class="text-sm text-muted">None of the selected files can be converted.</p>`}
          </div>
          <footer class="hidden border-t border-line px-4 py-4 sm:px-5 lg:block">
            ${convertButton(summary.ready, 'convert-desktop')}
          </footer>
        </aside>
      </div>
      <div class="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur lg:hidden ${summary.ready ? '' : 'hidden'}">
        ${convertButton(summary.ready, 'convert-mobile')}
      </div>`;
  }

  function stepMarker(index: number, label: string, current: number) {
    const done = current > index;
    const active = current === index;
    return `
      <li class="flex items-center gap-2 ${active ? 'text-ink' : done ? 'text-muted' : 'text-faint'}" ${active ? 'aria-current="step"' : ''}>
        <span class="grid h-6 w-6 place-items-center rounded-full text-xs font-medium ${done ? 'bg-ink text-on-ink' : active ? 'bg-signal text-white' : 'border border-line-strong'}">${done ? '✓' : index}</span>
        <span class="${active ? 'font-medium' : ''}">${label}</span>
      </li>`;
  }

  function convertButton(ready: number, focusKey: string) {
    const hint = `<span class="kbd">${modKey}</span><span class="kbd">↵</span>`;
    return `
      <button type="button" class="btn btn-primary btn-lg w-full" data-start data-focus="${focusKey}" ${ready ? '' : 'disabled'}>
        <i data-lucide="arrow-right-left"></i>
        ${ready ? `Convert ${ready} file${ready === 1 ? '' : 's'}` : 'Nothing to convert'}
      </button>
      <p class="mt-2 hidden items-center justify-center gap-1.5 text-xs text-faint lg:flex">${ready ? `${hint} to start` : 'Add files or retry failed ones'}</p>`;
  }

  function progressSummary() {
    const summary = summarize(view());
    if (summary.active === 0) return '';
    const parts = [`${summary.active} in progress`];
    if (summary.finished) parts.push(`${summary.finished} done`);
    if (summary.failed) parts.push(`${summary.failed} failed`);
    return `
      <div class="flex items-center gap-3 border-b border-line bg-sunken/40 px-4 py-2.5 text-[13px] sm:px-5">
        <span class="text-muted">${parts.join(' · ')}</span>
        <div class="meter flex-1" role="progressbar" aria-label="Overall progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${summary.percent}"><span style="width:${summary.percent}%"></span></div>
        <span class="num text-xs text-muted">${summary.percent}%</span>
      </div>`;
  }

  function notices(summary: ReturnType<typeof summarize>) {
    const blocks: string[] = [];
    if (summary.interrupted) {
      blocks.push(`
        <div class="notice notice-warn m-3 sm:mx-5">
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
    return `<li data-row="${escapeHTML(item.id)}" data-focus="row-${escapeHTML(item.id)}" tabindex="${tabIndex}" class="px-4 py-3.5 outline-none focus-visible:bg-sunken/50 focus-visible:shadow-[inset_3px_0_0_rgb(var(--signal))] sm:px-5" aria-label="${escapeHTML(rowLabel(item))}">${rowInner(item)}</li>`;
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

  function rowInner(item: Item) {
    const meta = item.type === 'unknown' ? null : TYPE_META[item.type];
    const p = item.progress;
    const target = item.options
      ? outputSummary(config, item.options)
      : item.type !== 'unknown' && item.status === 'ready'
        ? outputSummary(config, states[item.type])
        : '';
    const percent = Math.round(itemPercent({ status: item.status, uploadPercent: p?.uploadPercent, convertPercent: p?.convertPercent }));
    const showMeter = ['uploading', 'paused', 'queued', 'converting', 'waiting'].includes(item.status);
    return `
      <div class="flex items-start gap-3">
        <span class="relative grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-sunken text-muted">
          <i data-lucide="${meta?.fileIcon || 'file-question'}" class="h-[18px] w-[18px]"></i>
          ${meta ? `<span class="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-surface ${meta.dot}"></span>` : ''}
        </span>
        <div class="min-w-0 flex-1">
          <p class="truncate text-[15px] font-medium" title="${escapeHTML(item.name)}">${escapeHTML(item.name)}</p>
          <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
            ${statusChip(item)}
            <span class="num text-xs">${humanBytes(item.size)}${item.status === 'finished' && p?.outputSizeBytes ? ` → ${humanBytes(p.outputSizeBytes)}` : ''}</span>
            ${target ? `<span class="text-xs text-faint">→ ${escapeHTML(target)}</span>` : ''}
            ${item.status === 'finished' && p?.expiresAt ? expiryNote(p.expiresAt) : ''}
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-0.5">${actions(item)}</div>
      </div>
      ${
        showMeter
          ? `
        <div class="mt-3 flex items-center gap-3 pl-[52px]">
          <div class="meter ${item.status === 'paused' ? 'is-paused' : ''} ${item.status === 'waiting' || (item.status === 'queued' && !p?.convertPercent) || (item.status === 'uploading' && !p?.pausable && !p?.uploadPercent) ? 'is-indeterminate' : ''}" role="progressbar" aria-label="${escapeHTML(item.name)} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
            <span style="width:${percent}%"></span>
          </div>
          <span class="num min-w-[5.5rem] max-w-[55%] shrink-0 truncate text-right text-xs text-faint">${escapeHTML(progressDetail(item))}</span>
        </div>`
          : ''
      }
      ${item.status === 'error' && p?.message ? `<p class="mt-2 pl-[52px] text-[13px] text-danger">${escapeHTML(errorHint(item))}</p>` : ''}
      ${item.status === 'finished' && openPreviews.has(item.id) ? preview(item) : ''}`;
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
    return `<span class="text-xs text-faint" title="${escapeHTML(at.toLocaleString())}">· Kept until ${escapeHTML(label)}</span>`;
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
          ${canPreview ? `<button type="button" class="icon-btn ${openPreviews.has(item.id) ? 'bg-sunken text-ink' : ''}" data-preview="${id}" data-focus="preview-${id}" aria-expanded="${openPreviews.has(item.id)}" aria-label="Preview ${name}" title="Preview"><i data-lucide="eye"></i></button>` : ''}
          <a class="btn btn-primary btn-sm ml-1" href="${escapeHTML(url)}" download data-focus="download-${id}" data-download="${id}" aria-label="Download ${name}"><i data-lucide="download"></i><span class="hidden sm:inline">Download</span></a>
          <button type="button" class="icon-btn" data-remove="${id}" data-focus="remove-${id}" aria-label="Remove ${name} from list" title="Remove from list"><i data-lucide="x"></i></button>`;
      }
      case 'error':
      case 'canceled':
        return item.file && item.options
          ? `<button type="button" class="btn btn-secondary btn-sm" data-retry="${id}" data-focus="retry-${id}"><i data-lucide="rotate-cw"></i>${item.progress?.expired ? 'Convert again' : item.progress?.failedStage === 'upload' && item.session && item.status === 'error' ? 'Resume' : 'Retry'}</button>${remove}`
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
          ? `<video class="max-h-80 w-full rounded-lg bg-black" controls preload="metadata" src="${url}"></video>`
          : `<img class="max-h-80 w-full rounded-lg object-contain" src="${url}" alt="Converted ${escapeHTML(item.name)}" />`;
    return `<div class="mt-3 rounded-xl border border-line bg-sunken/50 p-2 sm:ml-[52px]">${body}</div>`;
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
      if ('start' in data) return startAll();
      if ('downloadAll' in data) return downloadAll();
      if ('clearFinished' in data) return clearFinished();
      if ('shortcuts' in data) return showShortcuts();
      if ('logout' in data) return;
      const plainClick = !(event as MouseEvent).metaKey && !(event as MouseEvent).ctrlKey && !(event as MouseEvent).shiftKey && !(event as MouseEvent).altKey;
      if (data.download && plainClick) event.preventDefault();
      const item = items.find((candidate) => candidate.id === (data.remove || data.cancel || data.pause || data.resume || data.retry || data.preview || data.download));
      if (!item) return;
      focusedId = item.id;
      if (data.remove) removeItem(item.id);
      else if (data.cancel) cancelItem(item);
      else if (data.pause) item.controller?.pause();
      else if (data.resume) item.controller?.resume();
      else if (data.retry) retryItem(item);
      else if (data.download && plainClick) void download(item);
      else if (data.preview) {
        if (openPreviews.has(item.id)) openPreviews.delete(item.id);
        else openPreviews.add(item.id);
        renderRow(item.id);
      }
    });

    workspace.addEventListener('change', (event) => {
      const input = event.target as HTMLInputElement | HTMLSelectElement;
      if (input.dataset.settingsType !== undefined) {
        activeType = input.value as MediaType;
        renderAll();
        return;
      }
      if (input.dataset.setFormat) {
        const type = input.dataset.setFormat as MediaType;
        states[type].targetFormat = input.value;
        resetInvalidCodecOptions(states[type].options, formatById(config.catalog, input.value));
        if (input.value === 'gif' && states[type].options.loop === undefined) states[type].options.loop = true;
        rememberPrefs();
        renderAll();
        return;
      }
      if (input.dataset.preset) {
        const type = input.dataset.preset as MediaType;
        states[type].preset = input.value;
        rememberPrefs();
        renderAll();
        return;
      }
      if (input.dataset.option) {
        const [type, key] = input.dataset.option.split(':') as [MediaType, string];
        const options = states[type].options;
        if (input instanceof HTMLInputElement && input.type === 'checkbox') options[key] = input.checked;
        else if (input instanceof HTMLInputElement && input.type === 'number') {
          const value = Number(input.value);
          if (input.value === '' || !Number.isFinite(value) || value <= 0) delete options[key];
          else options[key] = Math.round(value);
        } else options[key] = input.value;
        if (key === 'audioCodec' && !audioCodecSupportsBitrate(formatById(config.catalog, states[type].targetFormat), String(options.audioCodec || ''))) {
          delete options.audioBitrate;
        }
        renderAll();
      }
    });

    workspace.addEventListener(
      'toggle',
      (event) => {
        const details = event.target as HTMLDetailsElement;
        if (details.dataset?.advanced) states[details.dataset.advanced as MediaType].advanced = details.open;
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
    return { targetFormat, preset, advanced: false, options: targetFormat === 'gif' ? { loop: true } : {} };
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

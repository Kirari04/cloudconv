import { cancelUpload, listUploads, queryWith, type UploadRecord } from './api';
import {
  bindModalLinks,
  closeModal,
  compactSelect,
  copyID,
  countActive,
  detailList,
  escapeHTML,
  fieldBlock,
  filterBar,
  formatBytes,
  formatDateTime,
  meter,
  openModal,
  pageHeader,
  pagination,
  plainDateTime,
  readForm,
  renderTable,
  searchInput,
  statusBadge,
  toast,
  toggleInput
} from './components';

export type UploadState = {
  limit: number;
  offset: number;
  q: string;
  status: string;
  mediaType: string;
  activeOnly: boolean;
};

export function defaultUploadState(): UploadState {
  return { limit: 50, offset: 0, q: '', status: '', mediaType: '', activeOnly: false };
}

const ACTIVE_STATUSES = new Set(['uploading', 'assembling']);

/** Cancel is meaningful while bytes are still arriving or jobs may still run. */
export function uploadCancelAvailable(upload: Pick<UploadRecord, 'status'>) {
  return upload.status !== 'canceled';
}

export function applyUploadFilters(state: UploadState, data: Record<string, string>, activeOnly: boolean) {
  state.q = (data.q || '').trim();
  state.status = data.status || '';
  state.mediaType = data.mediaType || '';
  state.activeOnly = activeOnly;
  state.offset = 0;
}

let latestRows: UploadRecord[] = [];

export async function renderUploads(state: UploadState, toolbar = '') {
  const status = state.activeOnly ? '' : state.status;
  const query = queryWith({ limit: state.limit, offset: state.offset, q: state.q, status, mediaType: state.mediaType });
  const page = await listUploads(query);
  latestRows = state.activeOnly ? (page.uploads ?? []).filter((u) => ACTIVE_STATUSES.has(u.status)) : page.uploads ?? [];
  const active = countActive([state.q, state.status, state.mediaType, state.activeOnly]);

  return `
    ${pageHeader('Uploads', 'Incoming files and resumable sessions. Canceling an upload also cancels its pending jobs.', toolbar)}
    ${filterBar(
      'uploads',
      `
      ${searchInput('q', state.q, 'File name, upload ID or IP', 'Search uploads')}
      ${compactSelect('status', state.status, 'Status', [['', 'Any status'], ['uploading', 'Uploading'], ['assembling', 'Assembling'], ['complete', 'Complete'], ['error', 'Failed'], ['canceled', 'Canceled']])}
      ${compactSelect('mediaType', state.mediaType, 'Media type', [['', 'Any type'], ['video', 'Video'], ['audio', 'Audio'], ['image', 'Image']])}
      ${toggleInput('activeOnly', state.activeOnly, 'In progress only')}
    `,
      active
    )}
    ${renderTable<UploadRecord>(
      [
        {
          label: 'File',
          primary: true,
          render: (u) => `
            <div class="flex min-w-0 items-center gap-2.5">
              <i data-lucide="${u.mediaType === 'video' ? 'file-video' : u.mediaType === 'audio' ? 'file-audio' : u.mediaType === 'image' ? 'file-image' : 'file-question'}" class="h-4 w-4 shrink-0 text-faint"></i>
              <span class="max-w-[18rem] truncate font-medium" title="${escapeHTML(u.originalFilename)}">${escapeHTML(u.originalFilename)}</span>
            </div>`
        },
        { label: 'Status', render: (u) => statusBadge(u.status) },
        {
          label: 'Received',
          render: (u) => `
            <div class="flex flex-col items-end gap-1 md:items-start">
              ${ACTIVE_STATUSES.has(u.status) ? meter(u.sizeBytes ? (u.bytesReceived / u.sizeBytes) * 100 : 0) : ''}
              <span class="num text-xs text-muted">${formatBytes(u.bytesReceived)} / ${formatBytes(u.sizeBytes)}</span>
            </div>`
        },
        { label: 'Source', render: (u) => `<span class="num text-xs">${escapeHTML(u.ipAddress || '—')}</span>${u.ownerUserId ? `<span class="ml-1.5 chip">account</span>` : ''}` },
        { label: 'ID', render: (u) => copyID(u.id) },
        { label: 'Updated', render: (u) => `<span class="text-xs">${formatDateTime(u.updatedAt)}</span>` },
        { label: 'Actions', actions: true, className: 'text-right', render: uploadActions }
      ],
      latestRows,
      active
        ? { icon: 'search', title: 'No uploads match these filters', filtered: true }
        : { icon: 'upload', title: 'No records found.', text: 'Uploads appear here while files are being sent and after they complete.' }
    )}
    ${pagination(page.total, page.limit, page.offset)}`;
}

function uploadActions(upload: UploadRecord) {
  const id = escapeHTML(upload.id);
  return `
    <div class="flex justify-end gap-0.5">
      <button class="icon-btn" type="button" data-upload-detail="${id}" aria-label="Details for upload ${id}" title="Details"><i data-lucide="info"></i></button>
      <button class="icon-btn is-danger" type="button" data-upload-cancel="${id}" ${uploadCancelAvailable(upload) ? '' : 'disabled'} aria-label="Cancel upload ${id}" title="Cancel upload"><i data-lucide="ban"></i></button>
    </div>`;
}

export function bindUploads(root: HTMLElement, rerender: () => Promise<void>) {
  const find = (id?: string) => latestRows.find((row) => row.id === id);
  root.querySelectorAll<HTMLButtonElement>('[data-upload-cancel]').forEach((button) => {
    button.addEventListener('click', () => {
      const upload = find(button.dataset.uploadCancel);
      if (upload) openCancel(upload, rerender);
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-upload-detail]').forEach((button) => {
    button.addEventListener('click', () => {
      const upload = find(button.dataset.uploadDetail);
      if (upload) openDetail(upload, rerender);
    });
  });
}

function openDetail(upload: UploadRecord, rerender: () => Promise<void>) {
  const rows: Array<[string, string]> = [
    ['Status', statusBadge(upload.status)],
    ['Media type', escapeHTML(upload.mediaType || '—')],
    ['Detected MIME', upload.detectedMime ? `<code class="num text-xs">${escapeHTML(upload.detectedMime)}</code>` : '—'],
    ['Received', `<span class="num">${formatBytes(upload.bytesReceived)} / ${formatBytes(upload.sizeBytes)}</span>`],
    ['Chunks', `<span class="num">${upload.chunkCount} × ${formatBytes(upload.chunkSizeBytes)}</span>`],
    ['Owner', upload.ownerUserId ? `<code class="num text-xs">${escapeHTML(upload.ownerUserId)}</code>` : 'Anonymous'],
    ['IP address', `<span class="num">${escapeHTML(upload.ipAddress || '—')}</span>`],
    ['Created', escapeHTML(plainDateTime(upload.createdAt))],
    ['Updated', escapeHTML(plainDateTime(upload.updatedAt))],
    ['Canceled', escapeHTML(plainDateTime(upload.canceledAt))]
  ];
  if (upload.artifactError) rows.push(['Artifact error', `<span class="text-danger">${escapeHTML(upload.artifactError)}</span>`]);
  if (upload.adminNote) rows.push(['Admin note', escapeHTML(upload.adminNote)]);
  openModal({
    title: upload.originalFilename,
    description: 'Upload details',
    body: `
      <div class="mb-4 text-xs text-muted"><code class="num break-all">${escapeHTML(upload.id)}</code></div>
      ${detailList(rows)}
      <div class="mt-5 flex flex-wrap gap-2">
        <button type="button" class="btn btn-secondary btn-sm" data-goto="jobs" data-goto-filter='${escapeHTML(JSON.stringify({ q: upload.id }))}'><i data-lucide="arrow-right-left"></i>Jobs from this upload</button>
        <button type="button" class="btn btn-secondary btn-sm" data-goto="events" data-goto-filter='${escapeHTML(JSON.stringify({ uploadId: upload.id }))}'><i data-lucide="scroll-text"></i>Events</button>
        ${uploadCancelAvailable(upload) ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-detail-cancel><i data-lucide="ban"></i>Cancel upload</button>` : ''}
      </div>`,
    onOpen: (form) => {
      bindModalLinks(form);
      form.querySelector('[data-detail-cancel]')?.addEventListener('click', () => openCancel(upload, rerender));
    }
  });
}

function openCancel(upload: UploadRecord, rerender: () => Promise<void>) {
  openModal({
    title: 'Cancel upload',
    description: 'Queued or running jobs from this upload are canceled and its files deleted. Finished job records stay visible.',
    body: `
      <div class="mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-sunken/70 px-3.5 py-3">
        ${statusBadge(upload.status)}
        <span class="min-w-0 flex-1 truncate font-medium">${escapeHTML(upload.originalFilename)}</span>
        <span class="num text-xs text-muted">${formatBytes(upload.sizeBytes)}</span>
      </div>
      ${fieldBlock('Note for the audit log', `<textarea class="field" name="note" placeholder="Optional"></textarea>`)}`,
    submitText: 'Cancel upload',
    cancelText: 'Keep',
    tone: 'danger',
    onSubmit: async (form) => {
      const result = await cancelUpload(upload.id, readForm(form).note || '');
      closeModal();
      const jobs = result.canceledJobIds?.length || 0;
      toast(`Upload canceled${jobs ? `, ${jobs} job${jobs === 1 ? '' : 's'} stopped` : ''}.`);
      await rerender();
    }
  });
}

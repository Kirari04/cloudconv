import { cancelJob, listJobs, queryWith, removeJob, type JobRecord } from './api';
import {
  bindModalLinks,
  closeModal,
  compactSelect,
  copyID,
  countActive,
  dangerConfirmationValid,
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

export type JobState = {
  limit: number;
  offset: number;
  q: string;
  status: string;
  targetFormat: string;
  includeRemoved: boolean;
};

export function defaultJobState(): JobState {
  return { limit: 50, offset: 0, q: '', status: '', targetFormat: '', includeRemoved: false };
}

export function jobCancelAvailable(job: Pick<JobRecord, 'status'>) {
  return job.status === 'queued' || job.status === 'converting';
}

export function jobRemoveAvailable(job: Pick<JobRecord, 'status'>) {
  return job.status !== 'removed';
}

export function applyJobFilters(state: JobState, data: Record<string, string>, includeRemoved: boolean) {
  state.q = (data.q || '').trim();
  state.status = data.status || '';
  state.targetFormat = (data.targetFormat || '').trim().toLowerCase();
  state.includeRemoved = includeRemoved;
  state.offset = 0;
}

let latestRows: JobRecord[] = [];

export async function renderJobs(state: JobState, toolbar = '') {
  const query = queryWith({ limit: state.limit, offset: state.offset, q: state.q, status: state.status, targetFormat: state.targetFormat, includeRemoved: state.includeRemoved });
  const page = await listJobs(query);
  latestRows = page.jobs ?? [];
  const active = countActive([state.q, state.status, state.targetFormat, state.includeRemoved]);

  return `
    ${pageHeader('Jobs', 'Every conversion, newest first. Cancel running work or remove outputs.', toolbar)}
    ${filterBar(
      'jobs',
      `
      ${searchInput('q', state.q, 'Job ID, upload ID or file name', 'Search jobs')}
      ${compactSelect('status', state.status, 'Status', [['', 'Any status'], ['queued', 'Queued'], ['converting', 'Converting'], ['finished', 'Finished'], ['error', 'Failed'], ['canceled', 'Canceled'], ['removed', 'Removed']])}
      <label class="block flex-[1_1_7rem]"><span class="sr-only">Target format</span><input class="field font-mono" name="targetFormat" value="${escapeHTML(state.targetFormat)}" placeholder="Format, e.g. mp4" /></label>
      ${toggleInput('includeRemoved', state.includeRemoved, 'Include removed')}
    `,
      active
    )}
    ${renderTable<JobRecord>(
      [
        {
          label: 'Job',
          primary: true,
          render: (j) => `
            <div class="flex flex-wrap items-center gap-2">
              ${statusBadge(j.status)}
              <span class="font-mono text-[13px] uppercase">${escapeHTML(j.targetFormat)}</span>
              <span class="text-xs text-faint">${escapeHTML(j.preset)}</span>
            </div>
            ${j.error ? `<p class="mt-1 max-w-sm truncate text-xs text-danger" title="${escapeHTML(j.error)}">${escapeHTML(j.error)}</p>` : ''}`
        },
        { label: 'Progress', render: (j) => (j.status === 'finished' ? `<span class="num text-xs text-faint">100%</span>` : meter(j.progressPercentage, j.status === 'error' ? 'is-danger' : j.status === 'canceled' || j.status === 'removed' ? 'is-paused' : '')) },
        { label: 'ID', render: (j) => copyID(j.id) },
        {
          label: 'Upload',
          render: (j) => `<button type="button" class="font-mono text-xs text-signal-ink underline decoration-signal/30 underline-offset-2 hover:decoration-signal" data-goto="uploads" data-goto-filter='${escapeHTML(JSON.stringify({ q: j.uploadId }))}' title="Show upload ${escapeHTML(j.uploadId)}">${escapeHTML(j.uploadId.slice(0, 8))}</button>`
        },
        { label: 'Output', render: (j) => (j.outputSizeBytes ? `<span class="num text-xs">${formatBytes(j.outputSizeBytes)}</span>` : '<span class="text-faint">—</span>') },
        { label: 'Created', render: (j) => `<span class="text-xs">${formatDateTime(j.createdAt)}</span>` },
        { label: 'Actions', actions: true, className: 'text-right', render: jobActions }
      ],
      latestRows,
      active
        ? { icon: 'search', title: 'No jobs match these filters', filtered: true }
        : { icon: 'arrow-right-left', title: 'No records found.', text: 'Conversions appear here as soon as someone uploads a file.' }
    )}
    ${pagination(page.total, page.limit, page.offset)}`;
}

function jobActions(job: JobRecord) {
  const id = escapeHTML(job.id);
  return `
    <div class="flex justify-end gap-0.5">
      <button class="icon-btn" type="button" data-job-detail="${id}" aria-label="Details for job ${id}" title="Details"><i data-lucide="info"></i></button>
      ${job.status === 'finished' ? `<a class="icon-btn" href="/download/${id}" download aria-label="Download output of job ${id}" title="Download output"><i data-lucide="download"></i></a>` : ''}
      <button class="icon-btn" type="button" data-job-cancel="${id}" ${jobCancelAvailable(job) ? '' : 'disabled'} aria-label="Cancel job ${id}" title="Cancel"><i data-lucide="ban"></i></button>
      <button class="icon-btn is-danger" type="button" data-job-remove="${id}" ${jobRemoveAvailable(job) ? '' : 'disabled'} aria-label="Remove job ${id}" title="Remove"><i data-lucide="trash-2"></i></button>
    </div>`;
}

export function bindJobs(root: HTMLElement, rerender: () => Promise<void>) {
  const find = (id?: string) => latestRows.find((row) => row.id === id);
  root.querySelectorAll<HTMLButtonElement>('[data-job-cancel]').forEach((button) => {
    button.addEventListener('click', () => {
      const job = find(button.dataset.jobCancel);
      if (job) openCancel(job, rerender);
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-job-remove]').forEach((button) => {
    button.addEventListener('click', () => {
      const job = find(button.dataset.jobRemove);
      if (job) openRemove(job, rerender);
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-job-detail]').forEach((button) => {
    button.addEventListener('click', () => {
      const job = find(button.dataset.jobDetail);
      if (job) openDetail(job, rerender);
    });
  });
}

function jobSummary(job: JobRecord) {
  return `
    <div class="mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-sunken/70 px-3.5 py-3">
      ${statusBadge(job.status)}
      <span class="font-mono text-[13px] uppercase">${escapeHTML(job.targetFormat)}</span>
      <code class="num ml-auto text-xs text-muted">${escapeHTML(job.id)}</code>
    </div>`;
}

function openCancel(job: JobRecord, rerender: () => Promise<void>) {
  openModal({
    title: 'Cancel job',
    description: job.status === 'converting' ? 'FFmpeg is stopped immediately. The upload is kept.' : 'The job leaves the queue. The upload is kept.',
    body: `${jobSummary(job)}${fieldBlock('Note for the audit log', `<textarea class="field" name="note" placeholder="Optional"></textarea>`)}`,
    submitText: 'Cancel job',
    cancelText: 'Keep running',
    tone: 'danger',
    onSubmit: async (form) => {
      await cancelJob(job.id, readForm(form).note || '');
      closeModal();
      toast('Job canceled.');
      await rerender();
    }
  });
}

function openRemove(job: JobRecord, rerender: () => Promise<void>) {
  const confirmation = job.id.slice(0, 8);
  openModal({
    title: 'Remove job',
    description: job.status === 'converting' ? 'FFmpeg is stopped, then the output and job files are deleted.' : 'Deletes the output file and hides the job from users. This cannot be undone.',
    body: `
      ${jobSummary(job)}
      <div class="grid gap-4">
        ${fieldBlock(`Type ${confirmation} to confirm`, `<input class="field font-mono" name="confirm" autocomplete="off" spellcheck="false" placeholder="${confirmation}" />`)}
        ${fieldBlock('Note for the audit log', `<textarea class="field" name="note" placeholder="Optional"></textarea>`)}
      </div>`,
    submitText: 'Remove job',
    tone: 'danger',
    canSubmit: (form) => dangerConfirmationValid(confirmation, readForm(form).confirm || ''),
    onSubmit: async (form) => {
      const data = readForm(form);
      if (!dangerConfirmationValid(confirmation, data.confirm)) throw new Error('Confirmation did not match.');
      const result = await removeJob(job.id, data.note || '');
      closeModal();
      toast(result.artifactError ? `Job removed, but files could not be deleted: ${result.artifactError}` : 'Job removed.', result.artifactError ? 'error' : 'info');
      await rerender();
    }
  });
}

function openDetail(job: JobRecord, rerender: () => Promise<void>) {
  const parsed = parseJSONObject(job.optionsJson);
  const rows: Array<[string, string]> = [
    ['Status', statusBadge(job.status)],
    ['Target', `<span class="font-mono uppercase">${escapeHTML(job.targetFormat)}</span> · ${escapeHTML(job.preset)}`],
    ['Progress', `<span class="num">${Number(job.progressPercentage || 0)}%</span>`],
    ['Output size', job.outputSizeBytes ? `<span class="num">${formatBytes(job.outputSizeBytes)}</span>` : '—'],
    ['Created', escapeHTML(plainDateTime(job.createdAt))],
    ['Started', escapeHTML(plainDateTime(job.startedAt))],
    ['Finished', escapeHTML(plainDateTime(job.finishedAt))],
    ['Owner', job.ownerUserId ? `<code class="num text-xs">${escapeHTML(job.ownerUserId)}</code>` : 'Anonymous']
  ];
  if (typeof parsed.effectiveVideoEncoder === 'string' && parsed.effectiveVideoEncoder) rows.push(['Video encoder', `<code class="num text-xs">${escapeHTML(parsed.effectiveVideoEncoder)}</code>`]);
  if (typeof parsed.effectiveAudioEncoder === 'string' && parsed.effectiveAudioEncoder) rows.push(['Audio encoder', `<code class="num text-xs">${escapeHTML(parsed.effectiveAudioEncoder)}</code>`]);
  if (job.outputPath) rows.push(['Output path', `<code class="num break-all text-xs">${escapeHTML(job.outputPath)}</code>`]);
  if (job.artifactError) rows.push(['Artifact error', `<span class="text-danger">${escapeHTML(job.artifactError)}</span>`]);
  if (job.adminNote) rows.push(['Admin note', escapeHTML(job.adminNote)]);

  openModal({
    title: 'Job details',
    body: `
      <div class="mb-4 flex items-center gap-2 text-xs text-muted"><code class="num break-all">${escapeHTML(job.id)}</code></div>
      ${job.error ? `<p class="notice notice-danger mb-4"><i data-lucide="triangle-alert"></i><span>${escapeHTML(job.error)}</span></p>` : ''}
      ${detailList(rows)}
      <details class="mt-5 rounded-xl border border-line">
        <summary class="cursor-pointer px-3.5 py-2.5 text-sm font-medium text-muted hover:text-ink">Options sent to FFmpeg</summary>
        <pre class="max-h-64 overflow-auto border-t border-line bg-sunken/60 px-3.5 py-3 font-mono text-xs leading-relaxed">${escapeHTML(safeJSON(job.optionsJson))}</pre>
      </details>
      <div class="mt-5 flex flex-wrap gap-2">
        <button type="button" class="btn btn-secondary btn-sm" data-goto="events" data-goto-filter='${escapeHTML(JSON.stringify({ jobId: job.id }))}'><i data-lucide="scroll-text"></i>Events for this job</button>
        <button type="button" class="btn btn-secondary btn-sm" data-goto="uploads" data-goto-filter='${escapeHTML(JSON.stringify({ q: job.uploadId }))}'><i data-lucide="upload"></i>Source upload</button>
        ${jobCancelAvailable(job) ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-detail-cancel><i data-lucide="ban"></i>Cancel job</button>` : ''}
      </div>`,
    onOpen: (form) => {
      bindModalLinks(form);
      form.querySelector('[data-detail-cancel]')?.addEventListener('click', () => openCancel(job, rerender));
    }
  });
}

function safeJSON(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || '{}';
  }
}

function parseJSONObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

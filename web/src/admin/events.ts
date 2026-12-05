import { listEvents, queryWith, type EventRecord } from './api';
import { compactSelect, countActive, escapeHTML, filterBar, formatDateTime, pageHeader, pagination, plainDateTime, renderTable, searchInput } from './components';

export type EventState = {
  limit: number;
  offset: number;
  q: string;
  level: string;
  kind: string;
  jobId: string;
  uploadId: string;
  userId: string;
};

export const destructiveKinds = new Set(['job.canceled', 'job.removed', 'upload.canceled', 'user.deleted', 'user.disabled', 'user.password_reset']);

export function defaultEventState(): EventState {
  return { limit: 100, offset: 0, q: '', level: '', kind: '', jobId: '', uploadId: '', userId: '' };
}

export function applyEventFilters(state: EventState, data: Record<string, string>) {
  state.q = (data.q || '').trim();
  state.level = data.level || '';
  state.kind = (data.kind || '').trim();
  state.jobId = (data.jobId || '').trim();
  state.uploadId = (data.uploadId || '').trim();
  state.userId = (data.userId || '').trim();
  state.offset = 0;
}

export async function renderEvents(state: EventState) {
  const page = await listEvents(
    queryWith({ limit: state.limit, offset: state.offset, q: state.q, level: state.level, kind: state.kind, jobId: state.jobId, uploadId: state.uploadId, userId: state.userId })
  );
  const rows = page.events ?? [];
  const active = countActive([state.q, state.level, state.kind, state.jobId, state.uploadId, state.userId]);
  const scope = [
    state.jobId && ['Job', state.jobId],
    state.uploadId && ['Upload', state.uploadId],
    state.userId && ['User', state.userId]
  ].filter(Boolean) as Array<[string, string]>;

  return `
    ${pageHeader('Events', 'Audit trail of sign-ins, admin actions, uploads and conversions.')}
    ${filterBar(
      'events',
      `
      ${searchInput('q', state.q, 'Message, kind or metadata', 'Search events')}
      ${compactSelect('level', state.level, 'Level', [['', 'Any level'], ['info', 'Info'], ['warn', 'Warning'], ['error', 'Error']])}
      <label class="block flex-[1_1_10rem]">
        <span class="sr-only">Event kind</span>
        <input class="field font-mono text-[13px]" name="kind" value="${escapeHTML(state.kind)}" placeholder="Kind, e.g. job.removed" list="event-kinds" />
        <datalist id="event-kinds">${[...destructiveKinds, 'auth.login', 'setup.completed'].map((kind) => `<option value="${kind}"></option>`).join('')}</datalist>
      </label>
      <input type="hidden" name="jobId" value="${escapeHTML(state.jobId)}" />
      <input type="hidden" name="uploadId" value="${escapeHTML(state.uploadId)}" />
      <input type="hidden" name="userId" value="${escapeHTML(state.userId)}" />
    `,
      active
    )}
    ${
      scope.length
        ? `<p class="-mt-1 mb-4 flex flex-wrap items-center gap-2 text-[13px] text-muted">Showing events for ${scope
            .map(([label, value]) => `<span class="chip">${label} <code class="num">${escapeHTML(value.slice(0, 8))}</code></span>`)
            .join(' ')}</p>`
        : ''
    }
    ${renderTable<EventRecord>(
      [
        {
          label: 'Event',
          primary: true,
          render: (e) => `
            <div class="flex items-start gap-2.5">
              <span class="mt-1.5 h-2 w-2 shrink-0 rounded-full ${e.level === 'error' ? 'bg-danger' : e.level === 'warn' ? 'bg-warn' : 'bg-line-strong'}" title="${escapeHTML(e.level)}"></span>
              <div class="min-w-0">
                <p class="text-sm leading-snug">${escapeHTML(e.message)}</p>
                <p class="mt-0.5 flex flex-wrap items-center gap-2">
                  <span class="font-mono text-xs ${destructiveKinds.has(e.kind) ? 'rounded bg-danger-soft px-1.5 text-danger' : 'text-faint'}">${escapeHTML(e.kind)}</span>
                  ${e.level !== 'info' ? `<span class="chip ${e.level === 'error' ? 'chip-danger' : 'chip-warn'}">${escapeHTML(e.level)}</span>` : ''}
                </p>
                ${
                  e.metadataJson && e.metadataJson !== '{}' && e.metadataJson !== 'null'
                    ? `<details class="mt-1.5"><summary class="cursor-pointer text-xs text-faint hover:text-ink">Metadata</summary><pre class="mt-1.5 max-h-48 max-w-xl overflow-auto rounded-lg bg-sunken/70 p-2.5 font-mono text-[11px] leading-relaxed text-muted">${escapeHTML(formatMetadata(e.metadataJson))}</pre></details>`
                    : ''
                }
              </div>
            </div>`
        },
        {
          label: 'Related',
          render: (e) =>
            [
              e.jobId ? link('jobs', { q: e.jobId }, 'Job', e.jobId) : '',
              e.uploadId ? link('uploads', { q: e.uploadId }, 'Upload', e.uploadId) : '',
              e.actorUserId ? link('users', { q: e.actorUserId }, 'By', e.actorUserId) : ''
            ]
              .filter(Boolean)
              .join('') || '<span class="text-faint">—</span>'
        },
        { label: 'When', className: 'whitespace-nowrap', render: (e) => `<span class="text-xs" title="${escapeHTML(plainDateTime(e.createdAt))}">${formatDateTime(e.createdAt)}</span>` }
      ],
      rows,
      active ? { icon: 'search', title: 'No events match these filters', filtered: true } : { icon: 'scroll-text', title: 'No records found.' }
    )}
    ${pagination(page.total, page.limit, page.offset)}`;
}

function link(tab: string, filter: Record<string, string>, label: string, id: string) {
  return `
    <button type="button" class="mb-1 mr-1 inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-xs text-muted hover:border-line-strong hover:text-ink" data-goto="${tab}" data-goto-filter='${escapeHTML(JSON.stringify(filter))}' title="${escapeHTML(id)}">
      ${label} <code class="num">${escapeHTML(id.slice(0, 8))}</code>
    </button>`;
}

export function bindEvents(_root: HTMLElement) {
  /* all interactions are delegated to the admin router */
}

function formatMetadata(value: string) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

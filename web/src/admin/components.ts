import { humanBytes } from '../catalog';
import { escapeHTML, relativeTime } from '../ui/dom';

export { escapeHTML } from '../ui/dom';
export { toast } from '../ui/toast';
import { closeModal } from '../ui/modal';

export { closeModal, openModal, fieldBlock } from '../ui/modal';

export type TableColumn<T> = {
  label: string;
  render: (row: T) => string;
  className?: string;
  /** Shown as the card title on small screens. */
  primary?: boolean;
  actions?: boolean;
};

export type EmptyState = {
  icon?: string;
  title: string;
  text?: string;
  /** When filters are active, offer a reset button. */
  filtered?: boolean;
};

export function pageHeader(title: string, description: string, actions = '') {
  return `
    <header class="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight">${escapeHTML(title)}</h1>
        ${description ? `<p class="mt-1 text-sm text-muted">${escapeHTML(description)}</p>` : ''}
      </div>
      ${actions ? `<div class="flex flex-wrap items-center gap-2">${actions}</div>` : ''}
    </header>`;
}

export function renderTable<T>(columns: TableColumn<T>[], rows: T[], empty: EmptyState | string = 'No records found.') {
  if (rows.length === 0) return `<div class="card">${emptyState(typeof empty === 'string' ? { title: empty } : empty)}</div>`;
  return `
    <div class="card overflow-hidden">
      <div class="md:overflow-x-auto">
        <table class="table">
          <thead><tr>${columns.map((column) => `<th scope="col" class="${column.className || ''}">${column.actions ? `<span class="sr-only">${escapeHTML(column.label)}</span>` : escapeHTML(column.label)}</th>`).join('')}</tr></thead>
          <tbody>
            ${rows
              .map(
                (row) => `
              <tr>
                ${columns
                  .map((column) => {
                    const cls = [column.className || '', column.primary ? 'td-primary' : '', column.actions ? 'td-actions' : ''].join(' ').trim();
                    return `<td class="${cls}" ${column.primary || column.actions ? '' : `data-label="${escapeHTML(column.label)}"`}>${column.render(row)}</td>`;
                  })
                  .join('')}
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>`;
}

export function emptyState({ icon = 'inbox', title, text = '', filtered = false }: EmptyState) {
  return `
    <div class="flex flex-col items-center px-6 py-14 text-center">
      <span class="grid h-11 w-11 place-items-center rounded-xl bg-sunken text-faint"><i data-lucide="${icon}" class="h-5 w-5"></i></span>
      <p class="mt-3 font-medium">${escapeHTML(title)}</p>
      ${text ? `<p class="mt-1 max-w-sm text-sm text-muted">${escapeHTML(text)}</p>` : ''}
      ${filtered ? `<button type="button" class="btn btn-secondary btn-sm mt-4" data-clear-filters><i data-lucide="filter-x"></i>Clear filters</button>` : ''}
    </div>`;
}

export function errorState(message: string) {
  return `
    <div class="card flex flex-col items-center px-6 py-14 text-center">
      <span class="grid h-11 w-11 place-items-center rounded-xl bg-danger-soft text-danger"><i data-lucide="triangle-alert" class="h-5 w-5"></i></span>
      <p class="mt-3 font-medium">Could not load this page</p>
      <p class="mt-1 max-w-sm text-sm text-muted">${escapeHTML(message)}</p>
      <button type="button" class="btn btn-secondary btn-sm mt-4" data-reload><i data-lucide="rotate-cw"></i>Try again</button>
    </div>`;
}

export function loadingState() {
  return `
    <div aria-hidden="true">
      <div class="skeleton mb-2 h-7 w-48"></div>
      <div class="skeleton mb-8 h-4 w-80 max-w-full"></div>
      <div class="card space-y-3 p-5">
        ${Array.from({ length: 5 }, () => '<div class="skeleton h-9"></div>').join('')}
      </div>
    </div>
    <span class="sr-only" role="status">Loading</span>`;
}

/** A filter toolbar. Selects/checkboxes apply on change; text inputs on Enter. */
export function filterBar(name: string, content: string, activeCount: number) {
  return `
    <form class="mb-4 flex flex-wrap items-end gap-2" data-filters="${name}" role="search">
      ${content}
      <button class="btn btn-secondary" type="submit"><i data-lucide="search"></i><span class="sr-only sm:not-sr-only">Search</span></button>
      ${activeCount ? `<button class="btn btn-ghost" type="button" data-clear-filters><i data-lucide="filter-x"></i>Clear${activeCount > 1 ? ` (${activeCount})` : ''}</button>` : ''}
    </form>`;
}

export function searchInput(name: string, value: string, placeholder: string, label: string) {
  return `
    <label class="relative min-w-[12rem] flex-[2_1_14rem]">
      <span class="sr-only">${escapeHTML(label)}</span>
      <i data-lucide="search" class="pointer-events-none absolute left-3 top-3 h-4 w-4 text-faint"></i>
      <input class="field pl-9" type="search" name="${escapeHTML(name)}" value="${escapeHTML(value)}" placeholder="${escapeHTML(placeholder)}" />
    </label>`;
}

export function field(label: string, inner: string, grow = '1 1 9rem') {
  return `
    <label class="block" style="flex:${grow}">
      <span class="label">${escapeHTML(label)}</span>
      ${inner}
    </label>`;
}

export function textInput(name: string, value = '', placeholder = '', attrs = '') {
  return `<input class="field" name="${escapeHTML(name)}" value="${escapeHTML(value)}" placeholder="${escapeHTML(placeholder)}" ${attrs} />`;
}

export function selectInput(name: string, value: string, options: Array<[string, string]>, attrs = '') {
  return `
    <select class="field" name="${escapeHTML(name)}" ${attrs}>
      ${options.map(([id, label]) => `<option value="${escapeHTML(id)}" ${id === value ? 'selected' : ''}>${escapeHTML(label)}</option>`).join('')}
    </select>`;
}

export function compactSelect(name: string, value: string, label: string, options: Array<[string, string]>) {
  return `
    <label class="block flex-[1_1_9rem]">
      <span class="sr-only">${escapeHTML(label)}</span>
      ${selectInput(name, value, options, `aria-label="${escapeHTML(label)}"`)}
    </label>`;
}

export function toggleInput(name: string, checked: boolean, label: string) {
  return `
    <label class="flex h-10 cursor-pointer items-center gap-2 rounded-[10px] border border-line bg-surface px-3 text-sm text-muted hover:border-line-strong">
      <input type="checkbox" class="checkbox" name="${escapeHTML(name)}" ${checked ? 'checked' : ''} />
      ${escapeHTML(label)}
    </label>`;
}

/** Back-compat alias for older call sites. */
export const checkboxInput = toggleInput;

export function pagination(total: number, limit: number, offset: number) {
  if (total <= limit && offset === 0) {
    return total ? `<p class="px-1 py-3 text-xs text-faint"><span class="num">${total}</span> ${total === 1 ? 'record' : 'records'}</p>` : '';
  }
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + limit, total);
  return `
    <nav class="flex flex-wrap items-center justify-between gap-3 px-1 py-3 text-xs text-faint" aria-label="Pagination">
      <span><span class="num">${from}–${to}</span> of <span class="num">${total}</span></span>
      <div class="flex gap-1.5">
        <button class="btn btn-secondary btn-sm" type="button" data-page="prev" ${offset <= 0 ? 'disabled' : ''}><i data-lucide="chevron-left"></i>Previous</button>
        <button class="btn btn-secondary btn-sm" type="button" data-page="next" ${offset + limit >= total ? 'disabled' : ''}>Next<i data-lucide="chevron-right"></i></button>
      </div>
    </nav>`;
}

const STATUS_TONE: Record<string, string> = {
  finished: 'chip-ok',
  complete: 'chip-ok',
  converting: 'chip-signal chip-dot',
  uploading: 'chip-signal chip-dot',
  assembling: 'chip-signal chip-dot',
  queued: 'chip-warn',
  error: 'chip-danger',
  canceled: '',
  removed: ''
};

export function statusBadge(status: string) {
  const tone = STATUS_TONE[status] ?? '';
  return `<span class="chip ${tone}">${escapeHTML(status || 'unknown')}</span>`;
}

export function meter(percent: number, tone = '') {
  const value = Math.max(0, Math.min(100, Math.round(percent || 0)));
  return `
    <div class="flex min-w-[7rem] items-center gap-2">
      <div class="meter ${tone}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}"><span style="width:${value}%"></span></div>
      <span class="num w-9 text-right text-xs text-faint">${value}%</span>
    </div>`;
}

export function formatBytes(value: unknown) {
  return humanBytes(Number(value || 0));
}

export function formatDateTime(value: unknown) {
  if (!value) return '<span class="text-faint">—</span>';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return '<span class="text-faint">—</span>';
  return `<time class="whitespace-nowrap text-muted" datetime="${date.toISOString()}" title="${escapeHTML(date.toLocaleString())}">${escapeHTML(relativeTime(date))}</time>`;
}

export function plainDateTime(value: unknown) {
  if (!value) return '—';
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

export function shortID(value: string, length = 8) {
  return `<code class="num rounded bg-sunken px-1.5 py-0.5 text-[12px] text-muted" title="${escapeHTML(value)}">${escapeHTML(value.slice(0, length))}</code>`;
}

/** A short ID that copies the full value when clicked. */
export function copyID(value: string, length = 8) {
  if (!value) return '<span class="text-faint">—</span>';
  return `<button type="button" class="group inline-flex items-center gap-1 rounded" data-copy="${escapeHTML(value)}" aria-label="Copy ${escapeHTML(value)}">${shortID(value, length)}<i data-lucide="copy" class="h-3 w-3 text-faint opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"></i></button>`;
}

export function detailList(rows: Array<[string, string]>) {
  return `
    <dl class="grid gap-x-6 gap-y-3 sm:grid-cols-2">
      ${rows
        .map(
          ([label, value]) => `
        <div class="min-w-0">
          <dt class="text-xs text-faint">${escapeHTML(label)}</dt>
          <dd class="mt-0.5 break-words text-sm">${value}</dd>
        </div>`
        )
        .join('')}
    </dl>`;
}

export function readForm(form: HTMLFormElement) {
  const data = new FormData(form);
  const out: Record<string, string> = {};
  data.forEach((value, key) => {
    out[key] = String(value);
  });
  return out;
}

export function getChecked(form: HTMLFormElement, name: string) {
  return Boolean(form.querySelector<HTMLInputElement>(`[name="${CSS.escape(name)}"]`)?.checked);
}

export function dangerConfirmationValid(expected: string, actual: string) {
  return expected.trim() !== '' && actual.trim() === expected.trim();
}

export function countActive(values: Array<string | boolean | undefined>) {
  return values.filter((value) => value !== undefined && value !== '' && value !== false).length;
}

export async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Dialogs live outside the admin root, so cross-section links inside them are replayed
 * through a hidden proxy element that the admin router does see.
 */
export function bindModalLinks(container: HTMLElement) {
  container.querySelectorAll<HTMLElement>('[data-goto]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      closeModal();
      const proxy = document.createElement('button');
      proxy.type = 'button';
      proxy.hidden = true;
      proxy.dataset.goto = link.dataset.goto || '';
      if (link.dataset.gotoFilter) proxy.dataset.gotoFilter = link.dataset.gotoFilter;
      const panel = document.querySelector('#admin-panel');
      if (!panel) return;
      panel.appendChild(proxy);
      proxy.click();
      proxy.remove();
    });
  });
}

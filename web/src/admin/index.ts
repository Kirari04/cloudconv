import type { SessionUser } from '../api';
import { humanBytes } from '../catalog';
import { escapeHTML, patch } from '../ui/dom';
import { activateIcons } from '../ui/icons';
import { isModalOpen } from '../ui/modal';
import { brand } from '../ui/shell';
import { toast } from '../ui/toast';
import { listEvents, listJobs, listUploads, queryWith, summary, type EventRecord, type JobRecord } from './api';
import { copyID, copyText, errorState, formatDateTime, loadingState, meter, pageHeader, readForm, statusBadge } from './components';
import { applyEventFilters, bindEvents, defaultEventState, renderEvents } from './events';
import { applyJobFilters, bindJobs, defaultJobState, renderJobs } from './jobs';
import { bindSettings, hasUnsavedSettings, renderSettings } from './settings';
import { applyUploadFilters, bindUploads, defaultUploadState, renderUploads } from './uploads';
import { applyUserFilters, bindUsers, defaultUserState, renderUsers } from './users';

export type AdminTab = 'overview' | 'jobs' | 'uploads' | 'users' | 'events' | 'settings';

const tabs: Array<{ id: AdminTab; label: string; icon: string }> = [
  { id: 'overview', label: 'Overview', icon: 'activity' },
  { id: 'jobs', label: 'Jobs', icon: 'arrow-right-left' },
  { id: 'uploads', label: 'Uploads', icon: 'upload' },
  { id: 'users', label: 'Users', icon: 'users' },
  { id: 'events', label: 'Events', icon: 'scroll-text' },
  { id: 'settings', label: 'Settings', icon: 'sliders-horizontal' }
];

const LIVE_TABS = new Set<AdminTab>(['overview', 'jobs', 'uploads']);
const REFRESH_MS = 5000;

const state = {
  tab: 'overview' as AdminTab,
  live: true,
  lastLoaded: 0,
  counts: { jobs: 0, uploads: 0, failed: 0 },
  users: defaultUserState(),
  uploads: defaultUploadState(),
  jobs: defaultJobState(),
  events: defaultEventState()
};

type Filterable = { offset: number; limit: number };

function sectionState(tab: AdminTab): (Filterable & Record<string, unknown>) | undefined {
  if (tab === 'users') return state.users;
  if (tab === 'uploads') return state.uploads;
  if (tab === 'jobs') return state.jobs;
  if (tab === 'events') return state.events;
  return undefined;
}

export async function renderAdmin(root: HTMLElement, session?: SessionUser) {
  const current = session?.user;
  state.tab = tabFromHash();
  root.removeAttribute('aria-busy');
  root.innerHTML = layout(current?.email || '');
  activateIcons(root);
  const panel = root.querySelector<HTMLElement>('#admin-panel')!;
  let loading = 0;

  async function rerender(options: { quiet?: boolean } = {}) {
    const ticket = ++loading;
    updateNav(root);
    if (!options.quiet) {
      panel.setAttribute('aria-busy', 'true');
      if (!panel.childElementCount) patch(panel, loadingState());
    }
    try {
      const [html] = await Promise.all([tabContent(current), refreshCounts()]);
      if (ticket !== loading) return;
      patch(panel, html);
      state.lastLoaded = Date.now();
      bindTab(root, current, rerenderSafe);
    } catch (error) {
      if (ticket !== loading) return;
      if (options.quiet) return;
      patch(panel, errorState(error instanceof Error ? error.message : 'Request failed.'));
    } finally {
      if (ticket === loading) panel.removeAttribute('aria-busy');
      updateNav(root);
    }
  }

  const rerenderSafe = async () => {
    try {
      await rerender({ quiet: true });
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Request failed.', 'error');
    }
  };

  const navigate = async (tab: AdminTab, filters?: Record<string, unknown>) => {
    if (state.tab === 'settings' && tab !== 'settings' && hasUnsavedSettings() && !window.confirm('Discard unsaved settings changes?')) {
      history.replaceState(null, '', '#settings');
      return;
    }
    const target = sectionState(tab);
    if (target && filters) {
      Object.assign(target, freshState(tab), { limit: target.limit }, filters);
      target.offset = 0;
    }
    state.tab = tab;
    if (window.location.hash !== `#${tab}`) history.pushState(null, '', `#${tab}`);
    panel.replaceChildren();
    await rerender();
    panel.querySelector<HTMLElement>('h1')?.focus({ preventScroll: false });
  };

  window.addEventListener('hashchange', () => {
    const tab = tabFromHash();
    if (tab !== state.tab) void navigate(tab);
  });
  window.addEventListener('popstate', () => {
    const tab = tabFromHash();
    if (tab !== state.tab) void navigate(tab);
  });
  window.addEventListener('beforeunload', (event) => {
    if (hasUnsavedSettings()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  root.addEventListener('click', async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('a, button');
    if (!target) return;
    const data = target.dataset;
    if (data.tab) {
      event.preventDefault();
      await navigate(data.tab as AdminTab);
      return;
    }
    if (data.goto) {
      event.preventDefault();
      await navigate(data.goto as AdminTab, data.gotoFilter ? JSON.parse(data.gotoFilter) : undefined);
      return;
    }
    if (data.copy !== undefined) {
      const copied = await copyText(data.copy);
      toast(copied ? 'Copied to clipboard.' : 'Clipboard is not available here.', copied ? 'info' : 'error');
      return;
    }
    if (data.reload !== undefined) {
      await rerender();
      return;
    }
    if (data.live !== undefined) {
      state.live = !state.live;
      await rerender({ quiet: true });
      return;
    }
    const section = sectionState(state.tab);
    if (!section) return;
    if (data.page) {
      section.offset = data.page === 'next' ? section.offset + section.limit : Math.max(0, section.offset - section.limit);
      await rerender({ quiet: true });
      panel.querySelector<HTMLElement>('table, [data-filters]')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    if (data.clearFilters !== undefined) {
      const fresh = freshState(state.tab);
      if (fresh) Object.assign(section, fresh, { limit: section.limit });
      await rerender({ quiet: true });
    }
  });

  root.addEventListener('submit', async (event) => {
    const form = (event.target as HTMLElement).closest<HTMLFormElement>('[data-filters]');
    if (!form) return;
    event.preventDefault();
    applyFilters(state.tab, form);
    await rerender({ quiet: true });
  });

  root.addEventListener('change', async (event) => {
    const input = event.target as HTMLElement;
    const form = input.closest<HTMLFormElement>('[data-filters]');
    if (!form || input.matches('input[type="search"], input[type="text"], input:not([type])')) return;
    applyFilters(state.tab, form);
    await rerender({ quiet: true });
  });

  window.setInterval(() => {
    if (!state.live || !LIVE_TABS.has(state.tab) || document.hidden || isModalOpen()) return;
    const active = document.activeElement;
    if (active && panel.contains(active) && active.matches('input, select, textarea')) return;
    void rerender({ quiet: true });
  }, REFRESH_MS);

  await rerender();
}

function applyFilters(tab: AdminTab, form: HTMLFormElement) {
  const data = readForm(form);
  const checked = (name: string) => Boolean(form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.checked);
  if (tab === 'users') applyUserFilters(state.users, data);
  if (tab === 'uploads') applyUploadFilters(state.uploads, data, checked('activeOnly'));
  if (tab === 'jobs') applyJobFilters(state.jobs, data, checked('includeRemoved'));
  if (tab === 'events') applyEventFilters(state.events, data);
}

function freshState(tab: AdminTab) {
  if (tab === 'users') return defaultUserState();
  if (tab === 'uploads') return defaultUploadState();
  if (tab === 'jobs') return defaultJobState();
  if (tab === 'events') return defaultEventState();
  return undefined;
}

function tabFromHash(): AdminTab {
  const hash = window.location.hash.replace('#', '');
  return tabs.some((tab) => tab.id === hash) ? (hash as AdminTab) : 'overview';
}

async function refreshCounts() {
  try {
    const data = (await summary()) as Record<string, unknown>;
    state.counts = {
      jobs: Number(data.queuedJobs || 0) + Number(data.convertingJobs || 0),
      uploads: Number(data.activeUploads || 0),
      failed: Number(data.errorJobs || 0)
    };
  } catch {
    /* counts are decorative */
  }
}

async function tabContent(current: SessionUser['user']) {
  switch (state.tab) {
    case 'users':
      return renderUsers(state.users, current);
    case 'uploads':
      return renderUploads(state.uploads, liveControl());
    case 'jobs':
      return renderJobs(state.jobs, liveControl());
    case 'events':
      return renderEvents(state.events);
    case 'settings':
      return renderSettings();
    default:
      return renderOverview();
  }
}

function bindTab(root: HTMLElement, current: SessionUser['user'], rerender: () => Promise<void>) {
  if (state.tab === 'users') bindUsers(root, state.users, current, rerender);
  if (state.tab === 'uploads') bindUploads(root, rerender);
  if (state.tab === 'jobs') bindJobs(root, rerender);
  if (state.tab === 'events') bindEvents(root);
  if (state.tab === 'settings') bindSettings(root, rerender);
}

function liveControl() {
  return `
    <button type="button" class="btn btn-ghost btn-sm" data-live aria-pressed="${state.live}" title="${state.live ? 'Pause auto-refresh' : 'Resume auto-refresh'}">
      <span class="relative flex h-2 w-2">${state.live ? '<span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-ok opacity-60"></span>' : ''}<span class="relative inline-flex h-2 w-2 rounded-full ${state.live ? 'bg-ok' : 'bg-faint'}"></span></span>
      ${state.live ? 'Live' : 'Paused'}
    </button>
    <button type="button" class="btn btn-secondary btn-sm" data-reload aria-label="Refresh now"><i data-lucide="refresh-cw"></i></button>`;
}

function layout(email: string) {
  const footer = `
    <div class="flex flex-col gap-1 border-t border-line p-3">
      <a class="nav-link" href="/"><i data-lucide="arrow-left"></i>Converter</a>
      <div class="flex items-center gap-2 px-3 pt-2">
        <span class="min-w-0 flex-1 truncate text-xs text-faint" title="${escapeHTML(email)}">${escapeHTML(email)}</span>
        <button class="icon-btn" type="button" data-logout aria-label="Sign out" title="Sign out"><i data-lucide="log-out"></i></button>
      </div>
    </div>`;
  return `
    <div class="min-h-screen lg:grid lg:grid-cols-[236px_minmax(0,1fr)]">
      <aside class="sticky top-0 z-20 flex flex-col border-b border-line bg-canvas/95 backdrop-blur lg:h-screen lg:border-b-0 lg:border-r">
        <div class="flex h-14 items-center justify-between gap-3 px-4 lg:h-16">
          ${brand('Admin')}
          <div class="flex items-center gap-1 lg:hidden">
            <a class="btn btn-ghost btn-sm" href="/"><i data-lucide="arrow-left"></i>Converter</a>
            <button class="icon-btn" type="button" data-logout aria-label="Sign out"><i data-lucide="log-out"></i></button>
          </div>
        </div>
        <nav class="flex gap-1 overflow-x-auto px-3 pb-2 lg:flex-col lg:overflow-visible lg:pb-0" aria-label="Admin sections" id="admin-nav"></nav>
        <div class="mt-auto hidden lg:block">${footer}</div>
      </aside>
      <main id="main" class="min-w-0 px-4 py-6 sm:px-8 sm:py-8">
        <div id="admin-panel" class="mx-auto max-w-[1180px]" aria-live="polite"></div>
      </main>
    </div>`;
}

function updateNav(root: HTMLElement) {
  const nav = root.querySelector<HTMLElement>('#admin-nav');
  if (!nav) return;
  const count = (id: AdminTab) => (id === 'jobs' ? state.counts.jobs : id === 'uploads' ? state.counts.uploads : 0);
  patch(
    nav,
    tabs
      .map(
        (tab) => `
      <a class="nav-link shrink-0" href="#${tab.id}" data-tab="${tab.id}" data-focus="nav-${tab.id}" ${tab.id === state.tab ? 'aria-current="page"' : ''}>
        <i data-lucide="${tab.icon}"></i>${tab.label}
        ${count(tab.id) ? `<span class="nav-count" aria-label="${count(tab.id)} active">${count(tab.id)}</span>` : ''}
      </a>`
      )
      .join('')
  );
}

async function renderOverview() {
  const [summaryData, recentJobs, recentEvents, recentUploads] = await Promise.all([
    summary(),
    listJobs(queryWith({ limit: 8 })),
    listEvents(queryWith({ limit: 8 })),
    // Only used to put file names next to recent jobs; the overview still renders without it.
    listUploads(queryWith({ limit: 50 })).catch(() => ({ uploads: [] }))
  ]);
  const names = new Map(recentUploads.uploads.map((upload) => [upload.id, upload.originalFilename]));
  const data = summaryData as Record<string, unknown>;
  const disk = (data.disk || {}) as Record<string, number>;
  const n = (key: string) => Number(data[key] || 0);
  const metric = (label: string, value: string, tab: AdminTab, filter: Record<string, unknown>, tone = '') => `
    <button type="button" class="group flex min-w-0 flex-col items-start gap-1.5 py-4 pr-3 text-left" data-goto="${tab}" data-goto-filter='${escapeHTML(JSON.stringify(filter))}'>
      <span class="eyebrow group-hover:text-ink">${label}</span>
      <span class="section-title num text-[34px] ${tone}">${value}</span>
    </button>`;
  const diskEntries = Object.entries(disk);
  const diskTotal = diskEntries.reduce((sum, [, bytes]) => sum + Number(bytes || 0), 0);

  return `
    ${pageHeader('Overview', '', liveControl())}
    <section class="grid grid-cols-3 gap-x-4 border-y border-line-strong sm:grid-cols-6" aria-label="Queue status">
      ${metric('Converting', String(n('convertingJobs')), 'jobs', { status: 'converting' }, n('convertingJobs') ? 'text-signal-ink' : '')}
      ${metric('Queued', String(n('queuedJobs')), 'jobs', { status: 'queued' }, n('queuedJobs') ? 'text-warn' : '')}
      ${metric('Uploading', String(n('activeUploads')), 'uploads', { activeOnly: true, status: '' })}
      ${metric('Failed', String(n('errorJobs')), 'jobs', { status: 'error' }, n('errorJobs') ? 'text-danger' : '')}
      ${metric('Finished', String(n('finishedJobs')), 'jobs', { status: 'finished' })}
      ${metric('Output total', humanBytes(n('bytesProcessed')), 'jobs', { status: 'finished' })}
    </section>

    <div class="mt-10 grid items-start gap-10 xl:grid-cols-[minmax(0,1fr)_20rem] xl:gap-14">
      <section class="min-w-0" aria-labelledby="recent-jobs">
        <header class="flex h-10 items-center justify-between border-b border-line-strong">
          <h2 id="recent-jobs" class="eyebrow text-ink">Recent jobs</h2>
          <a href="#jobs" class="btn btn-ghost btn-sm -mr-3" data-tab="jobs">All jobs<i data-lucide="chevron-right"></i></a>
        </header>
        ${
          recentJobs.jobs.length === 0
            ? `<p class="border-b border-line py-4 text-sm text-muted">No conversions yet.</p>`
            : `<ul class="divide-y divide-line border-b border-line">${recentJobs.jobs.map((job) => jobLine(job, names.get(job.uploadId))).join('')}</ul>`
        }
      </section>

      <div class="min-w-0 space-y-8">
        <section aria-labelledby="storage-title">
          <header class="flex h-10 items-center justify-between border-b border-line-strong">
            <h2 id="storage-title" class="eyebrow text-ink">Storage</h2>
            <span class="num text-[13px] text-muted">${humanBytes(diskTotal)} on disk</span>
          </header>
          <div class="mt-4 space-y-3">
            ${
              diskEntries.length
                ? diskEntries
                    .map(
                      ([path, bytes]) => `
              <div>
                <div class="flex items-baseline justify-between gap-3 text-[13px]">
                  <span class="truncate capitalize text-muted" title="${escapeHTML(path)}">${escapeHTML(storageLabel(path))}</span>
                  <span class="num shrink-0">${humanBytes(Number(bytes || 0))}</span>
                </div>
                <div class="meter mt-1.5"><span style="width:${diskTotal ? Math.max(2, (Number(bytes || 0) / diskTotal) * 100) : 0}%"></span></div>
              </div>`
                    )
                    .join('')
                : '<p class="text-sm text-muted">No storage data.</p>'
            }
          </div>
        </section>

        <section aria-labelledby="recent-events">
          <header class="flex h-10 items-center justify-between border-b border-line-strong">
            <h2 id="recent-events" class="eyebrow text-ink">Activity</h2>
            <a href="#events" class="btn btn-ghost btn-sm -mr-3" data-tab="events">All events<i data-lucide="chevron-right"></i></a>
          </header>
          ${
            recentEvents.events.length === 0
              ? `<p class="py-4 text-sm text-muted">Nothing recorded yet.</p>`
              : `<ol class="divide-y divide-line">${recentEvents.events.map(eventLine).join('')}</ol>`
          }
        </section>
      </div>
    </div>`;
}

function jobLine(job: JobRecord, filename?: string) {
  const tail =
    job.status === 'converting'
      ? meter(job.progressPercentage)
      : job.error
        ? `<span class="max-w-[14rem] truncate text-xs text-danger" title="${escapeHTML(job.error)}">${escapeHTML(job.error)}</span>`
        : job.outputSizeBytes
          ? `<span class="num text-xs text-muted">${humanBytes(job.outputSizeBytes)}</span>`
          : '';
  return `
    <li class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[5.5rem_minmax(0,1fr)_auto_auto_4.5rem]">
      <span class="order-3 sm:order-none">${statusBadge(job.status)}</span>
      <div class="order-1 flex min-w-0 items-baseline gap-2 sm:order-none">
        <span class="truncate text-sm" title="${escapeHTML(filename || job.uploadId)}">${escapeHTML(filename || job.uploadId.slice(0, 8))}</span>
        <span class="shrink-0 text-faint">→</span>
        <span class="fmt-tag shrink-0">${escapeHTML(job.targetFormat)}</span>
        <span class="hidden shrink-0 text-xs capitalize text-faint md:inline">${escapeHTML(job.preset)}</span>
      </div>
      <span class="order-4 hidden sm:order-none sm:block">${tail}</span>
      <span class="order-5 hidden sm:order-none sm:block">${copyID(job.id)}</span>
      <span class="order-2 text-right text-xs sm:order-none">${formatDateTime(job.createdAt)}</span>
    </li>`;
}

function eventLine(event: EventRecord) {
  const tone = event.level === 'error' ? 'bg-danger' : event.level === 'warn' ? 'bg-warn' : 'bg-line-strong';
  return `
    <li class="flex items-baseline gap-2.5 py-2">
      <span class="h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-full ${tone}" aria-label="${escapeHTML(event.level)}"></span>
      <p class="min-w-0 flex-1 truncate text-[13px]" title="${escapeHTML(event.kind)}">${escapeHTML(event.message)}</p>
      <span class="shrink-0 text-xs">${formatDateTime(event.createdAt)}</span>
    </li>`;
}

/** Storage keys arrive as directory paths; the last segment is the readable part. */
function storageLabel(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

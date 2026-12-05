import type { AppConfig } from '../api';
import { escapeHTML } from './dom';

export const brandMark = `
  <svg viewBox="0 0 32 32" class="h-8 w-8 shrink-0" aria-hidden="true">
    <rect width="32" height="32" rx="6" class="fill-signal-ink"></rect>
    <path d="M9 12.5h12.5l-3.5-3.5M23 19.5H10.5l3.5 3.5" fill="none" stroke="rgb(var(--canvas))" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"></path>
  </svg>`;

export function brand(sub = '') {
  return `
    <a href="/" class="flex items-center gap-2.5 rounded-lg" aria-label="CloudConv home">
      ${brandMark}
      <span class="flex flex-col leading-none">
        <span class="text-[15px] font-semibold tracking-tight">CloudConv</span>
        ${sub ? `<span class="mt-1 text-[11px] font-medium text-faint">${escapeHTML(sub)}</span>` : ''}
      </span>
    </a>`;
}

export function appHeader(config: AppConfig) {
  const user = config.auth.user;
  return `
    <header class="border-b border-line/70">
      <div class="wrap flex h-16 items-center justify-between gap-4">
        ${brand()}
        <nav class="flex items-center gap-1.5" aria-label="Account">
          ${user?.role === 'admin' ? `<a class="btn btn-ghost btn-sm" href="/admin" aria-label="Admin"><i data-lucide="layout-dashboard"></i><span class="hidden sm:inline">Admin</span></a>` : ''}
          ${
            user
              ? `
                <span class="hidden max-w-[14rem] truncate px-2 text-[13px] text-muted md:inline" title="${escapeHTML(user.email)}">${escapeHTML(user.email)}</span>
                <button class="btn btn-ghost btn-sm" type="button" data-logout aria-label="Sign out"><i data-lucide="log-out"></i><span class="hidden sm:inline">Sign out</span></button>`
              : `<a class="btn btn-ghost btn-sm" href="/login">Sign in<i data-lucide="arrow-right"></i></a>`
          }
        </nav>
      </div>
    </header>`;
}

import { activateIcons } from './icons';

export function escapeHTML(value: unknown) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[char] || char
  );
}

/**
 * Re-render a region with innerHTML while keeping keyboard focus (and caret) on the
 * equivalent element. Elements are matched by `data-focus` or `id`, then by name+value
 * for radio groups.
 */
export function patch(container: HTMLElement, html: string) {
  const active = document.activeElement as HTMLElement | null;
  let selector = '';
  let selection: [number | null, number | null] | null = null;
  if (active && container.contains(active)) {
    selector = focusSelector(active);
    if (active instanceof HTMLInputElement && ['text', 'search', 'email', 'password'].includes(active.type)) {
      selection = [active.selectionStart, active.selectionEnd];
    }
  }
  container.innerHTML = html;
  activateIcons(container);
  if (!selector) return;
  const next = container.querySelector<HTMLElement>(selector);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (selection && next instanceof HTMLInputElement) {
    try {
      next.setSelectionRange(selection[0], selection[1]);
    } catch {
      /* not a text input */
    }
  }
}

function focusSelector(element: HTMLElement) {
  if (element.dataset.focus) return `[data-focus="${CSS.escape(element.dataset.focus)}"]`;
  if (element.id) return `#${CSS.escape(element.id)}`;
  if (element instanceof HTMLInputElement && element.name) {
    const base = `input[name="${CSS.escape(element.name)}"]`;
    return element.type === 'radio' ? `${base}[value="${CSS.escape(element.value)}"]` : base;
  }
  if (element instanceof HTMLSelectElement && element.name) return `select[name="${CSS.escape(element.name)}"]`;
  return '';
}

export function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const modKey = isMac ? '⌘' : 'Ctrl';

export function relativeTime(value: string | number | Date | undefined, now = Date.now()) {
  if (!value) return '';
  const date = new Date(value);
  const time = date.getTime();
  if (Number.isNaN(time)) return '';
  const seconds = Math.round((now - time) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  const units: Array<[number, string]> = [
    [60, 'min'],
    [3600, 'h'],
    [86400, 'd']
  ];
  if (abs < 3600) return `${Math.round(abs / units[0][0])} ${units[0][1]} ago`;
  if (abs < 86400) return `${Math.round(abs / units[1][0])} ${units[1][1]} ago`;
  if (abs < 86400 * 14) return `${Math.round(abs / units[2][0])} ${units[2][1]} ago`;
  return date.toLocaleDateString();
}

export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

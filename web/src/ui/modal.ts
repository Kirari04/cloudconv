import { escapeHTML } from './dom';
import { activateIcons } from './icons';

export type ModalOptions = {
  title: string;
  body: string;
  /** Short line under the title. */
  description?: string;
  submitText?: string;
  tone?: 'default' | 'danger';
  /** Return a message to block submission; called on submit. */
  onSubmit?: (form: HTMLFormElement) => void | Promise<void>;
  /** Called on every input; return false to disable the submit button. */
  canSubmit?: (form: HTMLFormElement) => boolean;
  /** Extra binding after the modal is in the DOM. */
  onOpen?: (form: HTMLFormElement) => void;
  onClose?: () => void;
  cancelText?: string;
};

let cleanup: (() => void) | undefined;
let restoreFocus: HTMLElement | null = null;
let keyHandler: ((event: KeyboardEvent) => void) | null = null;

export function isModalOpen() {
  return Boolean(document.querySelector('#modal-root')?.childElementCount);
}

export function closeModal() {
  const root = document.querySelector('#modal-root');
  if (!root || !root.childElementCount) return;
  cleanup?.();
  cleanup = undefined;
  root.replaceChildren();
  if (keyHandler) document.removeEventListener('keydown', keyHandler, true);
  keyHandler = null;
  document.body.style.overflow = '';
  const target = restoreFocus;
  restoreFocus = null;
  if (target?.isConnected) target.focus();
}

export function openModal(options: ModalOptions) {
  const root = document.querySelector<HTMLElement>('#modal-root');
  if (!root) return;
  cleanup?.();
  cleanup = options.onClose;
  if (!isModalOpen()) restoreFocus = document.activeElement as HTMLElement | null;
  if (keyHandler) document.removeEventListener('keydown', keyHandler, true);

  const submitClass = options.tone === 'danger' ? 'btn btn-danger' : 'btn btn-primary';
  const footer = options.onSubmit
    ? `
      <div class="flex flex-col-reverse gap-2 border-t border-line bg-sunken/40 px-5 py-4 sm:flex-row sm:justify-end">
        <button class="btn btn-secondary" type="button" data-modal-close>${escapeHTML(options.cancelText || 'Cancel')}</button>
        <button class="${submitClass}" type="submit" data-modal-submit>${escapeHTML(options.submitText || 'Confirm')}</button>
      </div>`
    : `
      <div class="flex justify-end border-t border-line bg-sunken/40 px-5 py-4">
        <button class="btn btn-secondary" type="button" data-modal-close>${escapeHTML(options.cancelText || 'Close')}</button>
      </div>`;

  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <form class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" novalidate>
        <header class="flex items-start justify-between gap-4 px-5 pb-1 pt-5">
          <div class="min-w-0">
            <h2 id="modal-title" class="text-lg font-semibold tracking-tight">${escapeHTML(options.title)}</h2>
            ${options.description ? `<p class="mt-1 text-sm text-muted">${escapeHTML(options.description)}</p>` : ''}
          </div>
          <button class="icon-btn -mr-2 -mt-1" type="button" data-modal-close aria-label="Close dialog"><i data-lucide="x"></i></button>
        </header>
        <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          ${options.body}
          <p class="notice notice-danger mt-4" data-modal-error role="alert" hidden></p>
        </div>
        ${footer}
      </form>
    </div>
  `;
  activateIcons(root);
  document.body.style.overflow = 'hidden';

  const form = root.querySelector<HTMLFormElement>('form')!;
  const submit = form.querySelector<HTMLButtonElement>('[data-modal-submit]');
  const errorBox = form.querySelector<HTMLElement>('[data-modal-error]')!;

  const refresh = () => {
    if (submit && options.canSubmit) submit.disabled = !options.canSubmit(form);
  };
  form.addEventListener('input', refresh);
  form.addEventListener('change', refresh);
  refresh();

  root.querySelectorAll('[data-modal-close]').forEach((button) => button.addEventListener('click', closeModal));
  root.querySelector('[data-modal-backdrop]')?.addEventListener('mousedown', (event) => {
    if (event.target === event.currentTarget) closeModal();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!options.onSubmit || (submit && submit.disabled)) return;
    errorBox.hidden = true;
    const label = submit?.innerHTML || '';
    if (submit) {
      submit.disabled = true;
      submit.innerHTML = `<span class="spinner"></span>${label}`;
    }
    try {
      await options.onSubmit(form);
    } catch (error) {
      errorBox.textContent = error instanceof Error ? error.message : 'Something went wrong.';
      errorBox.hidden = false;
    } finally {
      if (submit?.isConnected) {
        submit.innerHTML = label;
        submit.disabled = false;
        refresh();
      }
    }
  });

  keyHandler = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      form.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
    ).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', keyHandler, true);

  options.onOpen?.(form);
  const autofocus =
    form.querySelector<HTMLElement>('[autofocus]') ||
    form.querySelector<HTMLElement>('.modal input:not([type="hidden"]):not([disabled]), .modal textarea, .modal select') ||
    submit ||
    form.querySelector<HTMLElement>('[data-modal-close]');
  autofocus?.focus();
}

/** Shared markup helpers for modal bodies. */
export function fieldBlock(label: string, control: string, hint = '') {
  return `
    <label class="block">
      <span class="label">${escapeHTML(label)}</span>
      ${control}
      ${hint ? `<span class="hint block">${hint}</span>` : ''}
    </label>
  `;
}

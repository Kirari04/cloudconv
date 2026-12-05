import type { AppConfig } from '../api';
import { login, setup } from '../auth';
import { escapeHTML } from '../ui/dom';
import { activateIcons } from '../ui/icons';
import { brand } from '../ui/shell';

/** Only same-origin absolute paths are honoured, never protocol-relative URLs. */
export function safeNext(raw: string | null, fallback: string) {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return fallback;
  return raw;
}

function shell(title: string, description: string, body: string) {
  return `
    <div class="flex min-h-screen flex-col">
      <header class="wrap flex h-16 items-center justify-between">
        ${brand()}
        <a href="/" class="btn btn-ghost btn-sm"><i data-lucide="arrow-left"></i>Converter</a>
      </header>
      <main id="main" class="flex flex-1 items-start justify-center px-4 pb-16 pt-6 sm:items-center sm:pt-0">
        <div class="w-full max-w-[400px]">
          <h1 class="text-2xl font-semibold tracking-tight">${escapeHTML(title)}</h1>
          <p class="mt-1.5 text-sm text-muted">${description}</p>
          <div class="card mt-6 p-5 sm:p-6">${body}</div>
        </div>
      </main>
    </div>`;
}

function passwordField(name: string, label: string, autocomplete: string, extra = '') {
  return `
    <div>
      <label class="label" for="${name}">${label}</label>
      <div class="relative">
        <input id="${name}" class="field pr-11" type="password" name="${name}" autocomplete="${autocomplete}" required ${extra} />
        <button type="button" class="icon-btn absolute right-0.5 top-0.5" data-reveal="${name}" aria-label="Show password" aria-pressed="false"><i data-lucide="eye"></i></button>
      </div>
    </div>`;
}

function bindForm(root: HTMLElement, onSubmit: (data: FormData) => Promise<void>) {
  const form = root.querySelector<HTMLFormElement>('form')!;
  const error = form.querySelector<HTMLElement>('[data-form-error]')!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  form.querySelectorAll<HTMLButtonElement>('[data-reveal]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = form.querySelector<HTMLInputElement>(`#${button.dataset.reveal}`)!;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.setAttribute('aria-pressed', String(show));
      button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    error.hidden = true;
    const label = submit.innerHTML;
    submit.disabled = true;
    submit.innerHTML = `<span class="spinner"></span>${label}`;
    try {
      await onSubmit(new FormData(form));
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : 'Something went wrong.';
      error.hidden = false;
      submit.disabled = false;
      submit.innerHTML = label;
      activateIcons(submit);
      form.querySelector<HTMLInputElement>('input[type="password"]')?.select();
    }
  });
  form.querySelector<HTMLInputElement>('input:not([type="hidden"])')?.focus();
}

export function renderLogin(root: HTMLElement, config: AppConfig, message = '') {
  const params = new URLSearchParams(window.location.search);
  const requested = safeNext(params.get('next'), '');
  root.innerHTML = shell(
    'Sign in',
    config.setupNeeded ? 'No admin account exists yet. <a class="font-medium text-signal-ink underline underline-offset-2" href="/setup">Create the first one</a>.' : 'Use the account an administrator created for you.',
    `
      ${message ? `<p class="notice notice-info mb-4"><i data-lucide="info"></i><span>${escapeHTML(message)}</span></p>` : ''}
      <form class="grid gap-4" novalidate>
        <div>
          <label class="label" for="email">Email</label>
          <input id="email" class="field" type="email" name="email" autocomplete="username" required />
        </div>
        ${passwordField('password', 'Password', 'current-password')}
        <p class="notice notice-danger" data-form-error role="alert" hidden></p>
        <button class="btn btn-primary btn-lg mt-1 w-full" type="submit"><i data-lucide="log-in"></i>Sign in</button>
      </form>`
  );
  activateIcons(root);
  bindForm(root, async (data) => {
    const session = await login(String(data.get('email')), String(data.get('password')));
    const fallback = session.user?.role === 'admin' ? '/admin' : '/';
    window.location.href = requested && !(requested === '/admin' && session.user?.role !== 'admin') ? requested : fallback;
  });
}

export function renderSetup(root: HTMLElement, config: AppConfig) {
  if (!config.setupNeeded) {
    window.location.replace('/');
    return;
  }
  root.innerHTML = shell(
    'Create the first admin',
    'The setup token is set with <code class="num text-[13px]">CLOUDCONV_SETUP_TOKEN</code> or printed in the server log on first start.',
    `
      <form class="grid gap-4" novalidate>
        <div>
          <label class="label" for="setupToken">Setup token</label>
          <input id="setupToken" class="field num" name="setupToken" autocomplete="off" spellcheck="false" required />
        </div>
        <div>
          <label class="label" for="email">Email</label>
          <input id="email" class="field" type="email" name="email" autocomplete="username" required />
        </div>
        ${passwordField('password', 'Password', 'new-password', 'minlength="8" aria-describedby="password-hint"')}
        <p id="password-hint" class="-mt-2 text-xs text-faint">At least 8 characters.</p>
        <p class="notice notice-danger" data-form-error role="alert" hidden></p>
        <button class="btn btn-primary btn-lg mt-1 w-full" type="submit"><i data-lucide="shield"></i>Create admin</button>
      </form>`
  );
  activateIcons(root);
  bindForm(root, async (data) => {
    const email = String(data.get('email'));
    const password = String(data.get('password'));
    await setup(email, password, String(data.get('setupToken')).trim());
    try {
      await login(email, password);
      window.location.href = '/admin';
    } catch {
      window.location.href = '/login';
    }
  });
}

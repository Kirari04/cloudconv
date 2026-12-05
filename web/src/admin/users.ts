import type { SessionUser } from '../api';
import { createUser, deleteUser, listUsers, patchUser, queryWith, resetPassword, type Role, type UserRecord } from './api';
import {
  closeModal,
  compactSelect,
  copyText,
  countActive,
  dangerConfirmationValid,
  escapeHTML,
  fieldBlock,
  filterBar,
  formatDateTime,
  getChecked,
  openModal,
  pageHeader,
  pagination,
  readForm,
  renderTable,
  searchInput,
  selectInput,
  toast
} from './components';

export type UserState = {
  limit: number;
  offset: number;
  q: string;
  role: string;
  disabled: string;
};

export function defaultUserState(): UserState {
  return { limit: 50, offset: 0, q: '', role: '', disabled: '' };
}

export function protectedUserAction(user: UserRecord, current: SessionUser['user'], action: 'disable' | 'demote' | 'delete') {
  if (!current || user.id !== current.id) return '';
  if (action === 'disable') return 'You cannot disable your own account.';
  if (action === 'demote') return 'You cannot demote your own account.';
  return 'You cannot delete your own account.';
}

export function applyUserFilters(state: UserState, data: Record<string, string>) {
  state.q = (data.q || '').trim();
  state.role = data.role || '';
  state.disabled = data.disabled || '';
  state.offset = 0;
}

let latestRows: UserRecord[] = [];

export function rememberUsers(rows: UserRecord[]) {
  latestRows = rows;
}

export async function renderUsers(state: UserState, current: SessionUser['user']) {
  const page = await listUsers(queryWith({ limit: state.limit, offset: state.offset, q: state.q, role: state.role, disabled: state.disabled }));
  rememberUsers(page.users ?? []);
  const active = countActive([state.q, state.role, state.disabled]);
  return `
    ${pageHeader('Users', 'Accounts that can sign in. Admins can open this console.', `<button class="btn btn-primary" type="button" data-user-create><i data-lucide="user-plus"></i>New user</button>`)}
    ${filterBar(
      'users',
      `
      ${searchInput('q', state.q, 'Email or user ID', 'Search users')}
      ${compactSelect('role', state.role, 'Role', [['', 'Any role'], ['admin', 'Admin'], ['user', 'User']])}
      ${compactSelect('disabled', state.disabled, 'Status', [['', 'Any status'], ['false', 'Active'], ['true', 'Disabled']])}
    `,
      active
    )}
    ${renderTable<UserRecord>(
      [
        {
          label: 'Account',
          primary: true,
          render: (u) => `
            <div class="flex min-w-0 items-center gap-3">
              <span class="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-sunken text-xs font-semibold uppercase text-muted">${escapeHTML(u.email.slice(0, 1))}</span>
              <div class="min-w-0">
                <p class="truncate font-medium">${escapeHTML(u.email)}${current?.id === u.id ? ' <span class="chip ml-1">You</span>' : ''}</p>
                <p class="truncate font-mono text-xs text-faint">${escapeHTML(u.id)}</p>
              </div>
            </div>`
        },
        { label: 'Role', render: (u) => `<span class="chip ${u.role === 'admin' ? 'chip-signal' : ''}"><i data-lucide="${u.role === 'admin' ? 'shield' : 'user'}" class="h-3 w-3"></i>${u.role === 'admin' ? 'Admin' : 'User'}</span>` },
        { label: 'Status', render: (u) => (u.disabled ? '<span class="chip chip-danger chip-dot">Disabled</span>' : '<span class="chip chip-ok chip-dot">Active</span>') },
        { label: 'Last sign-in', render: (u) => `<span class="text-xs">${u.lastLoginAt ? formatDateTime(u.lastLoginAt) : '<span class="text-faint">Never</span>'}</span>` },
        { label: 'Actions', actions: true, className: 'text-right', render: (u) => userActions(u, current) }
      ],
      latestRows,
      active ? { icon: 'search', title: 'No users match these filters', filtered: true } : { icon: 'users', title: 'No records found.' }
    )}
    ${pagination(page.total, page.limit, page.offset)}`;
}

function userActions(user: UserRecord, current: SessionUser['user']) {
  const id = escapeHTML(user.id);
  const email = escapeHTML(user.email);
  const selfDisable = protectedUserAction(user, current, 'disable');
  const selfDelete = protectedUserAction(user, current, 'delete');
  return `
    <div class="flex justify-end gap-0.5">
      <button class="icon-btn" type="button" data-user-edit="${id}" aria-label="Edit ${email}" title="Edit"><i data-lucide="pencil"></i></button>
      <button class="icon-btn" type="button" data-user-reset="${id}" aria-label="Reset password for ${email}" title="Reset password"><i data-lucide="key-round"></i></button>
      <button class="icon-btn" type="button" data-user-toggle="${id}" ${selfDisable ? 'disabled' : ''} aria-label="${user.disabled ? 'Enable' : 'Disable'} ${email}" title="${escapeHTML(selfDisable || (user.disabled ? 'Enable' : 'Disable'))}"><i data-lucide="${user.disabled ? 'user-check' : 'user-x'}"></i></button>
      <button class="icon-btn is-danger" type="button" data-user-delete="${id}" ${selfDelete ? 'disabled' : ''} aria-label="Delete ${email}" title="${escapeHTML(selfDelete || 'Delete')}"><i data-lucide="trash-2"></i></button>
    </div>`;
}

export function bindUsers(root: HTMLElement, _state: UserState, current: SessionUser['user'], rerender: () => Promise<void>) {
  const find = (id?: string) => latestRows.find((row) => row.id === id);
  root.querySelector<HTMLButtonElement>('[data-user-create]')?.addEventListener('click', () => openCreate(rerender));
  root.querySelectorAll<HTMLButtonElement>('[data-user-edit]').forEach((button) => {
    button.addEventListener('click', () => {
      const user = find(button.dataset.userEdit);
      if (user) openEdit(user, current, rerender);
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-user-toggle]').forEach((button) => {
    button.addEventListener('click', async () => {
      const user = find(button.dataset.userToggle);
      if (!user) return;
      button.disabled = true;
      try {
        await patchUser(user.id, { disabled: !user.disabled });
        toast(user.disabled ? `${user.email} can sign in again.` : `${user.email} is disabled and signed out.`);
        await rerender();
      } catch (error) {
        button.disabled = false;
        toast(error instanceof Error ? error.message : 'Could not update user.', 'error');
      }
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-user-reset]').forEach((button) => {
    button.addEventListener('click', () => {
      const user = find(button.dataset.userReset);
      if (user) openReset(user);
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-user-delete]').forEach((button) => {
    button.addEventListener('click', () => {
      const user = find(button.dataset.userDelete);
      if (user) openDelete(user, rerender);
    });
  });
}

const roleOptions: Array<[string, string]> = [
  ['user', 'User — can convert files'],
  ['admin', 'Admin — can also manage this server']
];

function openCreate(rerender: () => Promise<void>) {
  openModal({
    title: 'New user',
    body: `
      <div class="grid gap-4">
        ${fieldBlock('Email', `<input class="field" type="email" name="email" autocomplete="off" required autofocus />`)}
        ${fieldBlock('Password', `<input class="field" type="password" name="password" autocomplete="new-password" minlength="8" required />`, 'At least 8 characters. Share it with the user through a secure channel.')}
        ${fieldBlock('Role', selectInput('role', 'user', roleOptions))}
      </div>`,
    submitText: 'Create user',
    canSubmit: (form) => {
      const data = readForm(form);
      return /.+@.+/.test(data.email || '') && (data.password || '').length >= 8;
    },
    onSubmit: async (form) => {
      const data = readForm(form);
      await createUser({ email: data.email.trim(), password: data.password, role: data.role as Role });
      closeModal();
      toast(`${data.email.trim()} created.`);
      await rerender();
    }
  });
}

function openEdit(user: UserRecord, current: SessionUser['user'], rerender: () => Promise<void>) {
  const selfDemote = protectedUserAction(user, current, 'demote');
  const selfDisable = protectedUserAction(user, current, 'disable');
  openModal({
    title: 'Edit user',
    description: user.email,
    body: `
      <div class="grid gap-4">
        ${fieldBlock('Email', `<input class="field" type="email" name="email" value="${escapeHTML(user.email)}" required />`)}
        ${fieldBlock('Role', selectInput('role', user.role, roleOptions, selfDemote ? 'disabled' : ''), selfDemote ? escapeHTML(selfDemote) : '')}
        <label class="flex items-start gap-3 rounded-xl border border-line p-3 ${selfDisable ? 'opacity-60' : 'cursor-pointer'}">
          <input class="checkbox mt-0.5" type="checkbox" name="disabled" ${user.disabled ? 'checked' : ''} ${selfDisable ? 'disabled' : ''} />
          <span>
            <span class="block text-sm font-medium">Disable account</span>
            <span class="block text-xs text-muted">${selfDisable ? escapeHTML(selfDisable) : 'Blocks sign-in and ends active sessions.'}</span>
          </span>
        </label>
      </div>`,
    submitText: 'Save changes',
    onSubmit: async (form) => {
      const data = readForm(form);
      await patchUser(user.id, { email: data.email.trim(), role: (data.role || user.role) as Role, disabled: selfDisable ? user.disabled : getChecked(form, 'disabled') });
      closeModal();
      toast('User updated.');
      await rerender();
    }
  });
}

function openReset(user: UserRecord) {
  openModal({
    title: 'Reset password',
    description: user.email,
    body: fieldBlock('New password', `<input class="field" name="password" type="password" autocomplete="new-password" placeholder="Leave empty to generate one" />`, 'Existing sessions for this account are signed out.'),
    submitText: 'Reset password',
    canSubmit: (form) => {
      const value = readForm(form).password || '';
      return value === '' || value.length >= 8;
    },
    onSubmit: async (form) => {
      const result = await resetPassword(user.id, readForm(form).password);
      openModal({
        title: 'New password',
        description: `Shown once. Copy it now and send it to ${user.email}.`,
        body: `
          <div class="flex items-center gap-2">
            <input class="field num flex-1 text-center" readonly value="${escapeHTML(result.password)}" aria-label="New password" data-new-password />
            <button class="btn btn-secondary" type="button" data-copy-password><i data-lucide="copy"></i>Copy</button>
          </div>`,
        onOpen: (dialog) => {
          const input = dialog.querySelector<HTMLInputElement>('[data-new-password]');
          input?.addEventListener('focus', () => input.select());
          dialog.querySelector('[data-copy-password]')?.addEventListener('click', async () => {
            const copied = await copyText(result.password);
            if (!copied) input?.select();
            toast(copied ? 'Password copied.' : 'Select the text and copy it manually.', copied ? 'info' : 'error');
          });
        }
      });
    }
  });
}

function openDelete(user: UserRecord, rerender: () => Promise<void>) {
  openModal({
    title: 'Delete user',
    description: 'The account is removed permanently. Their past jobs stay in the history.',
    body: fieldBlock(`Type ${user.email} to confirm`, `<input class="field" name="confirm" autocomplete="off" spellcheck="false" placeholder="${escapeHTML(user.email)}" />`),
    submitText: 'Delete user',
    tone: 'danger',
    canSubmit: (form) => dangerConfirmationValid(user.email, readForm(form).confirm || ''),
    onSubmit: async (form) => {
      if (!dangerConfirmationValid(user.email, readForm(form).confirm || '')) throw new Error('Confirmation did not match.');
      await deleteUser(user.id);
      closeModal();
      toast(`${user.email} deleted.`);
      await rerender();
    }
  });
}

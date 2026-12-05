import { humanBytes } from '../catalog';
import { patchSettings, settings } from './api';
import { escapeHTML, pageHeader, readForm, toast } from './components';

type SettingType = 'boolean' | 'number' | 'bytes' | 'duration_min' | 'duration_hour' | 'duration_day' | 'text';
type SettingGroup = 'access' | 'storage' | 'performance' | 'security' | 'retention' | 'other';

interface SettingMeta {
  label: string;
  description: string;
  type: SettingType;
  group: SettingGroup;
  min?: number;
}

const GROUPS: Record<SettingGroup, { label: string; description: string; icon: string }> = {
  access: { label: 'Access', description: 'Who may upload and convert.', icon: 'user-check' },
  storage: { label: 'Uploads & storage', description: 'File size limits, chunking and disk safety.', icon: 'hard-drive' },
  performance: { label: 'Processing', description: 'Parallel work, queue size and time limits.', icon: 'cpu' },
  security: { label: 'Rate limits', description: 'Per-IP limits that protect the server from overload.', icon: 'shield-alert' },
  retention: { label: 'Retention', description: 'How long files and logs are kept.', icon: 'timer' },
  other: { label: 'Other', description: 'Settings without a dedicated editor.', icon: 'sliders-horizontal' }
};

export const SETTING_META: Record<string, SettingMeta> = {
  public_uploads_enabled: { label: 'Anonymous uploads', description: 'Let visitors convert files without signing in.', type: 'boolean', group: 'access' },
  max_upload_bytes: { label: 'Maximum file size', description: 'Largest file accepted per upload.', type: 'bytes', group: 'storage', min: 1 },
  chunk_size_bytes: { label: 'Chunk size', description: 'Size of each resumable upload piece. Smaller chunks recover faster on flaky connections.', type: 'bytes', group: 'storage', min: 1 },
  min_free_disk_bytes: { label: 'Free disk reserve', description: 'New uploads are refused when free space drops below this.', type: 'bytes', group: 'storage', min: 0 },
  max_concurrent_jobs: { label: 'Parallel conversions', description: 'Jobs FFmpeg runs at the same time.', type: 'number', group: 'performance', min: 1 },
  max_queue_depth: { label: 'Queue limit', description: 'Maximum waiting jobs across all users.', type: 'number', group: 'performance', min: 1 },
  conversion_timeout_minutes: { label: 'Conversion timeout', description: 'A job running longer than this is stopped.', type: 'duration_min', group: 'performance', min: 1 },
  upload_inactivity_timeout_minutes: { label: 'Upload inactivity timeout', description: 'Uploads with no new chunks for this long are abandoned and can no longer resume.', type: 'duration_min', group: 'performance', min: 1 },
  max_active_uploads_per_ip: { label: 'Concurrent uploads per IP', description: 'Uploads one address may run at once.', type: 'number', group: 'security', min: 1 },
  max_upload_starts_per_ip_per_hour: { label: 'Upload starts per IP per hour', description: 'New uploads one address may begin each hour.', type: 'number', group: 'security', min: 1 },
  max_jobs_per_ip_per_day: { label: 'Jobs per IP per day', description: 'Conversions one address may request each day.', type: 'number', group: 'security', min: 1 },
  finished_file_retention_hours: { label: 'Keep converted files', description: 'Download links stop working after this.', type: 'duration_hour', group: 'retention', min: 1 },
  failed_upload_retention_hours: { label: 'Keep failed uploads', description: 'Partial and failed uploads are cleaned up after this.', type: 'duration_hour', group: 'retention', min: 1 },
  event_retention_days: { label: 'Keep events', description: 'Audit log entries older than this are deleted.', type: 'duration_day', group: 'retention', min: 1 }
};

export const DEFAULT_SETTINGS: Record<string, string> = {
  public_uploads_enabled: 'true',
  max_upload_bytes: '10737418240',
  chunk_size_bytes: '16777216',
  max_queue_depth: '100',
  max_active_uploads_per_ip: '2',
  max_upload_starts_per_ip_per_hour: '10',
  max_jobs_per_ip_per_day: '25',
  max_concurrent_jobs: '1',
  conversion_timeout_minutes: '240',
  upload_inactivity_timeout_minutes: '30',
  finished_file_retention_hours: '24',
  failed_upload_retention_hours: '24',
  event_retention_days: '30',
  min_free_disk_bytes: '21474836480'
};

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
const FACTORS: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

let savedSettings: Record<string, string> = {};
let dirty = false;

export function hasUnsavedSettings() {
  return dirty;
}

function metaFor(key: string): SettingMeta {
  return SETTING_META[key] || { label: key.replace(/_/g, ' '), description: '', type: 'text', group: 'other' };
}

export async function renderSettings() {
  const result = await settings();
  savedSettings = { ...result.settings };
  dirty = false;
  const keys = Array.from(new Set([...Object.keys(SETTING_META), ...Object.keys(savedSettings)])).filter((key) => key in savedSettings || key in SETTING_META);
  const groups = (Object.keys(GROUPS) as SettingGroup[]).filter((group) => keys.some((key) => metaFor(key).group === group));

  return `
    ${pageHeader('Settings', 'Changes apply immediately after saving. No restart needed.', `<button class="btn btn-ghost btn-sm" type="button" data-settings-defaults><i data-lucide="rotate-ccw"></i>Load defaults</button>`)}
    <div class="grid gap-8 xl:grid-cols-[12rem_minmax(0,1fr)]">
      <nav class="hidden xl:block" aria-label="Settings sections">
        <ul class="sticky top-8 space-y-0.5 text-sm">
          ${groups.map((group) => `<li><a class="nav-link" href="#settings" data-scroll="settings-${group}"><i data-lucide="${GROUPS[group].icon}"></i>${GROUPS[group].label}</a></li>`).join('')}
        </ul>
      </nav>
      <form id="settings-form" class="space-y-8 pb-24" data-settings-form novalidate>
        ${groups.map((group) => renderGroup(group, keys.filter((key) => metaFor(key).group === group))).join('')}
      </form>
    </div>
    <div id="save-bar" class="pointer-events-none fixed inset-x-0 bottom-0 z-30 flex justify-center px-4 pb-4 opacity-0 transition-opacity lg:pl-[236px]" aria-hidden="true">
      <div class="pointer-events-auto flex w-full max-w-xl items-center gap-3 rounded-2xl bg-ink px-4 py-3 text-on-ink shadow-pop">
        <p class="min-w-0 flex-1 text-sm" id="save-status" role="status">Unsaved changes</p>
        <button class="btn btn-sm text-on-ink/80 hover:text-on-ink" type="button" data-settings-discard>Discard</button>
        <button class="btn btn-sm bg-on-ink text-ink hover:bg-on-ink/90" type="submit" form="settings-form"><i data-lucide="save"></i>Save</button>
      </div>
    </div>`;
}

function renderGroup(groupId: SettingGroup, keys: string[]) {
  const group = GROUPS[groupId];
  return `
    <section id="settings-${groupId}" class="scroll-mt-8" aria-labelledby="settings-${groupId}-title">
      <h2 id="settings-${groupId}-title" class="font-semibold">${escapeHTML(group.label)}</h2>
      <p class="mb-3 mt-0.5 text-[13px] text-muted">${escapeHTML(group.description)}</p>
      <div class="divide-y divide-line border-y border-line">
        ${keys
          .map((key) => {
            const meta = metaFor(key);
            const value = savedSettings[key] ?? DEFAULT_SETTINGS[key] ?? '';
            return `
            <div class="grid gap-3 py-4 sm:grid-cols-[minmax(0,1fr)_15rem] sm:items-center sm:gap-6" data-setting-row="${escapeHTML(key)}">
              <div class="min-w-0">
                <label class="flex items-center gap-2 text-sm font-medium" for="setting-${escapeHTML(key)}">${escapeHTML(meta.label)}<span class="hidden h-1.5 w-1.5 rounded-full bg-signal" data-changed-dot title="Changed"></span></label>
                ${meta.description ? `<p class="mt-0.5 text-[13px] text-muted">${escapeHTML(meta.description)}</p>` : ''}
                <p class="mt-1 hidden text-xs text-danger" data-setting-error role="alert"></p>
              </div>
              <div>${renderInput(key, value, meta)}</div>
            </div>`;
          })
          .join('')}
      </div>
    </section>`;
}

function renderInput(key: string, value: string, meta: SettingMeta) {
  const id = `setting-${escapeHTML(key)}`;
  if (meta.type === 'boolean') {
    return `
      <div class="seg grid-cols-2" role="radiogroup" aria-label="${escapeHTML(meta.label)}">
        <label><input type="radio" id="${id}" name="${escapeHTML(key)}" value="true" ${value === 'true' ? 'checked' : ''} /><span>On</span></label>
        <label><input type="radio" name="${escapeHTML(key)}" value="false" ${value !== 'true' ? 'checked' : ''} /><span>Off</span></label>
      </div>`;
  }
  if (meta.type === 'bytes') {
    const split = splitBytes(value);
    return `
      <div class="flex overflow-hidden rounded-[10px] border border-line bg-surface focus-within:border-signal focus-within:ring-2 focus-within:ring-signal/25">
        <input id="${id}" class="num h-10 w-full min-w-0 border-0 bg-transparent px-3 text-right text-sm focus:outline-none" type="number" min="0" step="any" inputmode="decimal" data-byte-value="${escapeHTML(key)}" value="${split.value}" aria-describedby="${id}-hint" />
        <select class="h-10 border-0 border-l border-line bg-sunken/60 px-2 text-xs font-medium text-muted focus:outline-none" data-byte-unit="${escapeHTML(key)}" aria-label="${escapeHTML(meta.label)} unit">
          ${UNITS.map((unit) => `<option value="${unit}" ${unit === split.unit ? 'selected' : ''}>${unit}</option>`).join('')}
        </select>
        <input type="hidden" name="${escapeHTML(key)}" value="${escapeHTML(value)}" />
      </div>
      <p id="${id}-hint" class="num mt-1 text-right text-[11px] text-faint" data-byte-hint="${escapeHTML(key)}">${escapeHTML(byteHint(value, split))}</p>`;
  }
  if (meta.type === 'text') {
    return `<input id="${id}" class="field" name="${escapeHTML(key)}" value="${escapeHTML(value)}" />`;
  }
  const suffix = meta.type === 'duration_min' ? 'min' : meta.type === 'duration_hour' ? 'hours' : meta.type === 'duration_day' ? 'days' : '';
  return `
    <div class="flex overflow-hidden rounded-[10px] border border-line bg-surface focus-within:border-signal focus-within:ring-2 focus-within:ring-signal/25">
      <input id="${id}" class="num h-10 w-full min-w-0 border-0 bg-transparent px-3 text-right text-sm focus:outline-none" type="number" min="${meta.min ?? 0}" step="1" inputmode="numeric" name="${escapeHTML(key)}" value="${escapeHTML(value)}" />
      ${suffix ? `<span class="flex w-16 shrink-0 items-center justify-center border-l border-line bg-sunken/60 text-xs text-muted">${suffix}</span>` : ''}
    </div>`;
}

/** A readable size, only when it says more than the value and unit already do. */
function byteHint(bytes: string, split: { value: string; unit: string }) {
  const readable = humanBytes(Number(bytes || 0));
  return readable === `${Number(split.value)} ${split.unit}` ? '' : `= ${readable}`;
}

export function splitBytes(bytes: string): { value: string; unit: string } {
  const total = Number.parseInt(bytes, 10);
  if (!Number.isFinite(total) || total <= 0) return { value: '0', unit: 'MB' };
  let unit = 0;
  let value = total;
  while (value >= 1024 && value % 1024 === 0 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (value >= 1024 && unit < UNITS.length - 1) {
    let approx = total;
    let approxUnit = 0;
    while (approx >= 1024 && approxUnit < UNITS.length - 1) {
      approx /= 1024;
      approxUnit += 1;
    }
    return { value: String(Number(approx.toFixed(2))), unit: UNITS[approxUnit] };
  }
  return { value: String(value), unit: UNITS[unit] };
}

export function joinBytes(value: string, unit: string): string {
  const number = Number.parseFloat(value);
  if (!Number.isFinite(number) || number < 0) return '';
  return String(Math.round(number * (FACTORS[unit] || 1)));
}

export function validateSetting(key: string, value: string): string {
  const meta = metaFor(key);
  if (meta.type === 'boolean' || meta.type === 'text') return '';
  if (value.trim() === '') return 'Enter a value.';
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number)) return 'Enter a whole number.';
  if (meta.min !== undefined && number < meta.min) return `Must be at least ${meta.type === 'bytes' ? humanBytes(meta.min) : meta.min}.`;
  return '';
}

export function bindSettings(root: HTMLElement, rerender: () => Promise<void>) {
  const form = root.querySelector<HTMLFormElement>('#settings-form');
  const bar = root.querySelector<HTMLElement>('#save-bar');
  const status = root.querySelector<HTMLElement>('#save-status');
  if (!form || !bar) return;

  const changedKeys = () => {
    const data = readForm(form);
    return Object.keys(data).filter((key) => (savedSettings[key] ?? '') !== data[key]);
  };

  const refresh = () => {
    const changed = changedKeys();
    dirty = changed.length > 0;
    form.querySelectorAll<HTMLElement>('[data-setting-row]').forEach((row) => {
      row.querySelector('[data-changed-dot]')?.classList.toggle('hidden', !changed.includes(row.dataset.settingRow || ''));
    });
    bar.classList.toggle('opacity-0', !dirty);
    bar.setAttribute('aria-hidden', String(!dirty));
    bar.querySelectorAll('button').forEach((button) => (button.tabIndex = dirty ? 0 : -1));
    if (status) status.textContent = `${changed.length} unsaved change${changed.length === 1 ? '' : 's'}`;
  };

  const syncBytes = (key: string) => {
    const valueInput = form.querySelector<HTMLInputElement>(`[data-byte-value="${CSS.escape(key)}"]`)!;
    const unitSelect = form.querySelector<HTMLSelectElement>(`[data-byte-unit="${CSS.escape(key)}"]`)!;
    const hidden = form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${CSS.escape(key)}"]`)!;
    hidden.value = joinBytes(valueInput.value, unitSelect.value);
    const hint = form.querySelector<HTMLElement>(`[data-byte-hint="${CSS.escape(key)}"]`);
    if (hint) hint.textContent = hidden.value ? byteHint(hidden.value, { value: valueInput.value, unit: unitSelect.value }) : 'Enter a size';
  };

  form.addEventListener('input', (event) => {
    const target = event.target as HTMLElement;
    const key = target.getAttribute('data-byte-value') || target.getAttribute('data-byte-unit');
    if (key) syncBytes(key);
    const row = target.closest<HTMLElement>('[data-setting-row]');
    if (row) showError(row, '');
    refresh();
  });
  form.addEventListener('change', refresh);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = readForm(form);
    let firstInvalid: HTMLElement | null = null;
    form.querySelectorAll<HTMLElement>('[data-setting-row]').forEach((row) => {
      const key = row.dataset.settingRow || '';
      const message = validateSetting(key, data[key] ?? '');
      showError(row, message);
      if (message && !firstInvalid) firstInvalid = row.querySelector<HTMLElement>('input:not([type="hidden"])');
    });
    if (firstInvalid) {
      (firstInvalid as HTMLElement).focus();
      toast('Fix the highlighted settings first.', 'error');
      return;
    }
    const changes = Object.fromEntries(changedKeys().map((key) => [key, data[key]]));
    if (Object.keys(changes).length === 0) return;
    try {
      await patchSettings(changes);
      dirty = false;
      toast(`Saved ${Object.keys(changes).length} setting${Object.keys(changes).length === 1 ? '' : 's'}.`);
      await rerender();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save settings.', 'error');
    }
  });

  root.querySelector('[data-settings-discard]')?.addEventListener('click', async () => {
    dirty = false;
    await rerender();
  });

  root.querySelectorAll<HTMLAnchorElement>('[data-scroll]').forEach((link) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const section = root.querySelector<HTMLElement>(`#${link.dataset.scroll}`);
      section?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      section?.querySelector<HTMLElement>('input:not([type="hidden"]), select')?.focus({ preventScroll: true });
    });
  });

  root.querySelector('[data-settings-defaults]')?.addEventListener('click', () => {
    Object.entries(DEFAULT_SETTINGS).forEach(([key, value]) => {
      const meta = SETTING_META[key];
      if (!meta) return;
      if (meta.type === 'boolean') {
        const radio = form.querySelector<HTMLInputElement>(`input[name="${key}"][value="${value}"]`);
        if (radio) radio.checked = true;
      } else if (meta.type === 'bytes') {
        const split = splitBytes(value);
        const valueInput = form.querySelector<HTMLInputElement>(`[data-byte-value="${key}"]`);
        const unitSelect = form.querySelector<HTMLSelectElement>(`[data-byte-unit="${key}"]`);
        if (valueInput) valueInput.value = split.value;
        if (unitSelect) unitSelect.value = split.unit;
        if (valueInput) syncBytes(key);
      } else {
        const input = form.querySelector<HTMLInputElement>(`input[name="${key}"]`);
        if (input) input.value = value;
      }
    });
    refresh();
    toast('Defaults loaded. Review and save to apply.');
  });

  refresh();
}

function showError(row: HTMLElement, message: string) {
  const box = row.querySelector<HTMLElement>('[data-setting-error]');
  if (!box) return;
  box.textContent = message;
  box.classList.toggle('hidden', !message);
  row.querySelectorAll<HTMLInputElement>('input:not([type="hidden"])').forEach((input) => input.setAttribute('aria-invalid', String(Boolean(message))));
}

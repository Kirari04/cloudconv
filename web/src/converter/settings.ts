import type { AppConfig } from '../api';
import {
  audioCodecSupportsBitrate,
  formatById,
  formatsFor,
  presetById,
  presetEffectFor,
  presetEffectKeyFor,
  presetPlaceholder,
  presetSummaryRows,
  type FormatOption,
  type MediaType
} from '../catalog';
import { escapeHTML } from '../ui/dom';
import { formatGroupLabel } from './state';

export type GroupState = {
  targetFormat: string;
  preset: string;
  advanced: boolean;
  options: Record<string, number | boolean | string>;
};

export const TYPE_META: Record<MediaType, { label: string; icon: string; fileIcon: string; dot: string }> = {
  video: { label: 'Video', icon: 'video', fileIcon: 'file-video', dot: 'bg-sky-500' },
  audio: { label: 'Audio', icon: 'music', fileIcon: 'file-audio', dot: 'bg-rose-500' },
  image: { label: 'Image', icon: 'image', fileIcon: 'file-image', dot: 'bg-amber-500' }
};

export function outputSummary(config: AppConfig, state: Pick<GroupState, 'targetFormat' | 'preset'>) {
  const preset = presetById(config.catalog, state.preset);
  return `${state.targetFormat.toUpperCase()} · ${preset?.label || state.preset}`;
}

type PanelInput = {
  config: AppConfig;
  types: Array<{ type: MediaType; count: number }>;
  active: MediaType;
  state: GroupState;
};

/** Output settings for the selected media type. Assumes at least one type is present. */
export function outputPanel({ config, types, active, state }: PanelInput) {
  return `
    ${
      types.length > 1
        ? `
      <div class="seg mb-5" style="grid-template-columns: repeat(${types.length}, minmax(0, 1fr))" role="radiogroup" aria-label="Media type">
        ${types
          .map(
            ({ type, count }) => `
          <label>
            <input type="radio" name="settings-type" value="${type}" ${type === active ? 'checked' : ''} data-settings-type />
            <span class="flex items-center gap-1.5"><span class="h-1.5 w-1.5 rounded-full ${TYPE_META[type].dot}"></span>${TYPE_META[type].label} <span class="num text-faint">${count}</span></span>
          </label>`
          )
          .join('')}
      </div>`
        : ''
    }
    <div class="space-y-5">
      ${formatPicker(config, active, state)}
      ${presetPicker(config, active, state)}
      ${presetSummaryBlock(config, active, state)}
      <details class="group rounded-xl border border-line" ${state.advanced ? 'open' : ''} data-advanced="${active}">
        <summary class="flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-sm font-medium text-muted hover:text-ink">
          <span class="flex items-center gap-2"><i data-lucide="sliders-horizontal" class="h-4 w-4"></i>Fine-tune</span>
          <i data-lucide="chevron-down" class="h-4 w-4 transition-transform group-open:rotate-180"></i>
        </summary>
        <div class="grid gap-3 border-t border-line px-3.5 py-3.5">
          ${advancedControls(active, state, config)}
          <p class="text-xs text-faint">Leave a field empty to use the preset value.</p>
        </div>
      </details>
    </div>`;
}

function formatPicker(config: AppConfig, type: MediaType, state: GroupState) {
  const formats = formatsFor(config.catalog, type);
  const groups = new Map<string, FormatOption[]>();
  formats.forEach((format) => {
    const list = groups.get(format.mediaType) || [];
    list.push(format);
    groups.set(format.mediaType, list);
  });
  const ordered = [...groups.entries()].sort(([a], [b]) => (a === type ? -1 : b === type ? 1 : 0));
  return `
    <fieldset>
      <legend class="label">Convert to</legend>
      <div class="space-y-3">
        ${ordered
          .map(
            ([kind, list]) => `
          <div role="radiogroup" aria-label="${escapeHTML(formatGroupLabel(type, kind))}">
            ${ordered.length > 1 ? `<div class="mb-1.5 text-xs text-faint">${escapeHTML(formatGroupLabel(type, kind))}</div>` : ''}
            <div class="fmt-grid">
              ${list
                .map(
                  (format) => `
                <label class="fmt" title="${escapeHTML(format.label)}">
                  <input type="radio" name="format-${type}" value="${escapeHTML(format.id)}" ${state.targetFormat === format.id ? 'checked' : ''} data-set-format="${type}" />
                  <span class="fmt-id">${escapeHTML(format.id)}</span>
                </label>`
                )
                .join('')}
            </div>
          </div>`
          )
          .join('')}
      </div>
    </fieldset>`;
}

function presetPicker(config: AppConfig, type: MediaType, state: GroupState) {
  const presets = config.catalog.presets;
  return `
    <fieldset>
      <legend class="label">Quality</legend>
      <div class="seg" style="grid-template-columns: repeat(${presets.length}, minmax(0, 1fr))" role="radiogroup" aria-label="Quality preset">
        ${presets
          .map((id) => {
            const preset = presetById(config.catalog, id);
            return `
          <label>
            <input type="radio" name="preset-${type}" value="${escapeHTML(id)}" ${state.preset === id ? 'checked' : ''} data-preset="${type}" />
            <span>${escapeHTML(preset?.label || id)}</span>
            <span class="text-[11px] font-normal text-faint">${escapeHTML(presetHint(config, id, type, state.targetFormat))}</span>
          </label>`;
          })
          .join('')}
      </div>
    </fieldset>`;
}

export function presetHint(config: AppConfig, presetId: string, type: MediaType, formatId: string) {
  const effect = presetEffectFor(config.catalog, presetId, type, formatId);
  const key = presetEffectKeyFor(type, formatById(config.catalog, formatId));
  const value = (name: string) => (typeof effect?.values?.[name] === 'number' ? Number(effect.values[name]) : 0);
  if (key === 'gif') return value('maxWidth') ? `${value('maxWidth')}px` : '';
  if (key === 'video') return value('maxHeight') ? `≤${value('maxHeight')}p` : '';
  if (key === 'image') return value('quality') ? `${value('quality')}%` : '';
  return 'same';
}

function presetSummaryBlock(config: AppConfig, type: MediaType, state: GroupState) {
  const format = formatById(config.catalog, state.targetFormat);
  const effect = presetEffectFor(config.catalog, state.preset, type, state.targetFormat);
  const preset = presetById(config.catalog, state.preset);
  const rows = presetSummaryRows(type, state.options, format, effect).filter((row) => row.label !== 'Output');
  return `
    <div class="rounded-xl bg-sunken/70 px-3.5 py-3" aria-live="polite">
      <p class="text-[13px] text-muted">${escapeHTML(effect?.summary || preset?.summary || 'Preset defaults')}</p>
      <dl class="mt-2 grid gap-1 text-[13px]">
        ${rows
          .map(
            (row) => `
          <div class="flex justify-between gap-3">
            <dt class="text-faint">${escapeHTML(row.label)}</dt>
            <dd class="text-right font-medium ${row.value.startsWith('Overridden') || row.value.startsWith('Limited') ? 'text-signal-ink' : ''}">${escapeHTML(row.value)}</dd>
          </div>`
          )
          .join('')}
      </dl>
    </div>`;
}

function advancedControls(type: MediaType, state: GroupState, config: AppConfig) {
  const format = formatById(config.catalog, state.targetFormat);
  const key = presetEffectKeyFor(type, format);
  const ph = (name: string, fallback: string) => presetPlaceholder(config.catalog, state.preset, type, state.targetFormat, name, fallback);
  if (key === 'gif') {
    return `
      <div class="grid grid-cols-2 gap-3">
        ${numberField(type, 'maxWidth', 'Width', 'px', state.options.maxWidth, ph('maxWidth', '480'))}
        ${numberField(type, 'framerate', 'Frame rate', 'fps', state.options.framerate, ph('framerate', '15'))}
      </div>
      <label class="flex cursor-pointer items-center gap-2.5 text-sm">
        <input type="checkbox" class="checkbox" data-option="${type}:loop" data-focus="${type}-loop" ${(state.options.loop ?? true) ? 'checked' : ''} />
        Loop forever
      </label>`;
  }
  if (key === 'video') {
    const bitrateOK = audioCodecSupportsBitrate(format, String(state.options.audioCodec || ''));
    return `
      <div class="grid grid-cols-2 gap-3">
        ${codecSelect(type, 'videoCodec', 'Video codec', state.options.videoCodec, format?.videoCodecs)}
        ${codecSelect(type, 'audioCodec', 'Audio codec', state.options.audioCodec, format?.audioCodecs)}
        ${numberField(type, 'maxHeight', 'Max height', 'px', state.options.maxHeight, ph('maxHeight', '720'))}
        ${numberField(type, 'framerate', 'Frame rate', 'fps', state.options.framerate, 'Original')}
        ${numberField(type, 'videoBitrate', 'Video bitrate', 'kbps', state.options.videoBitrate, 'Auto')}
        ${bitrateOK ? numberField(type, 'audioBitrate', 'Audio bitrate', 'kbps', state.options.audioBitrate, 'Auto') : ''}
      </div>`;
  }
  if (key === 'audio') {
    return `<div class="grid grid-cols-2 gap-3">${numberField(type, 'audioBitrate', 'Bitrate', 'kbps', state.options.audioBitrate, 'Auto')}</div>`;
  }
  return `
    <div class="grid grid-cols-2 gap-3">
      ${numberField(type, 'maxWidth', 'Max width', 'px', state.options.maxWidth, 'Original')}
      ${numberField(type, 'quality', 'Quality', '%', state.options.quality, ph('quality', '86'))}
    </div>`;
}

function numberField(type: MediaType, key: string, text: string, unit: string, value: unknown, placeholder: string) {
  const id = `opt-${type}-${key}`;
  return `
    <div>
      <label class="label" for="${id}">${escapeHTML(text)} <span class="text-faint">${escapeHTML(unit)}</span></label>
      <input id="${id}" class="field num" type="number" min="0" inputmode="numeric" data-option="${type}:${key}" value="${value ? escapeHTML(value) : ''}" placeholder="${escapeHTML(placeholder)}" />
    </div>`;
}

function codecSelect(type: MediaType, key: 'videoCodec' | 'audioCodec', text: string, value: unknown, codecs?: FormatOption['videoCodecs']) {
  if (!codecs?.length) return '';
  const id = `opt-${type}-${key}`;
  const selected = String(value || '');
  const recommended = codecs.find((codec) => codec.recommended) || codecs[0];
  return `
    <div>
      <label class="label" for="${id}">${escapeHTML(text)}</label>
      <select id="${id}" class="field" data-option="${type}:${key}">
        <option value="" ${selected === '' ? 'selected' : ''}>Auto (${escapeHTML(recommended.label)})</option>
        ${codecs
          .map(
            (codec) =>
              `<option value="${escapeHTML(codec.id)}" ${selected === codec.id ? 'selected' : ''} ${codec.available === false ? 'disabled' : ''}>${escapeHTML(codec.label)}${codec.available === false ? ' (unavailable)' : ''}</option>`
          )
          .join('')}
      </select>
    </div>`;
}

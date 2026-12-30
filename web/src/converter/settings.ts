import type { AppConfig } from '../api';
import {
  outputCapabilities,
  formatById,
  formatsFor,
  isAnimation,
  presetById,
  presetEffectFor,
  presetEffectKeyFor,
  type ConversionOptions,
  type FormatOption,
  type MediaType
} from '../catalog';
import { escapeHTML } from '../ui/dom';
import { limits, outputError } from './output';
import { formatGroupLabel } from './state';

export type GroupState = {
  targetFormat: string;
  preset: string;
  advanced: boolean;
  options: ConversionOptions;
};

export const TYPE_META: Record<MediaType, { label: string; fileIcon: string }> = {
  video: { label: 'Video', fileIcon: 'file-video' },
  audio: { label: 'Audio', fileIcon: 'file-audio' },
  image: { label: 'Image', fileIcon: 'file-image' }
};

export function outputSummary(config: AppConfig, state: Pick<GroupState, 'targetFormat' | 'preset' | 'options'>, type: MediaType) {
  const preset = presetById(config.catalog, state.preset);
  const caps = outputCapabilities(type, formatById(config.catalog, state.targetFormat), state.options);
  const label = state.targetFormat === 'webp' && type === 'video' ? (state.options.stillFrame ? 'Still' : 'Animated')
    : state.options.lossless ? 'Lossless' : caps.preset ? preset?.label || state.preset : '';
  return [state.targetFormat.toUpperCase(), label].filter(Boolean).join(' · ');
}

type PanelInput = {
  config: AppConfig;
  types: Array<{ type: MediaType; count: number }>;
  active: MediaType;
  scope?: { id: string; name: string };
  silent?: boolean;
  customCount?: number;
  state: GroupState;
};

/** Output settings for the selected media type. Assumes at least one type is present. */
export function outputPanel({ config, types, active, state, scope, silent, customCount = 0 }: PanelInput) {
  const caps = outputCapabilities(active, formatById(config.catalog, state.targetFormat), state.options);
  const error = outputError(config.catalog, active, state, { silent });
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
            <span class="flex items-center gap-1.5">${TYPE_META[type].label} <span class="num text-faint">${count}</span></span>
          </label>`
          )
          .join('')}
      </div>`
        : ''
    }
    <div class="space-y-5">
      ${scope ? `<div class="rounded-md bg-sunken p-3 text-sm">
          <div class="flex items-center justify-between gap-2">
            <span class="eyebrow">This output</span>
            <button type="button" class="text-xs font-medium text-signal-ink hover:underline" data-batch>Batch settings</button>
          </div>
          <p class="mt-1 truncate font-medium" title="${escapeHTML(scope.name)}">${escapeHTML(scope.name)}</p>
          <button type="button" class="mt-1 text-xs text-muted hover:underline" data-inherit="${escapeHTML(scope.id)}">Reset to batch settings</button>
        </div>` : customCount ? `<p class="text-xs text-muted">Batch settings leave ${customCount} customized output${customCount === 1 ? '' : 's'} unchanged.</p>` : ''}
      ${formatPicker(config, active, state, silent)}
      <p role="alert" data-option-error class="text-sm text-danger" ${error ? '' : 'hidden'}>${escapeHTML(error)}</p>
      ${active === 'video' && state.targetFormat === 'webp' ? webpMode(state) : ''}
      ${caps.preset ? presetPicker(config, active, state) : ''}
      <details class="group border-y border-line" ${state.advanced ? 'open' : ''} data-advanced="${active}">
        <summary class="flex cursor-pointer list-none items-center justify-between gap-2 py-2.5 text-sm font-medium text-muted hover:text-ink">
          <span>Fine-tune</span>
          <i data-lucide="chevron-down" class="h-4 w-4 transition-transform group-open:rotate-180"></i>
        </summary>
        <div class="grid gap-3 pb-3.5">
          ${advancedControls(active, state, config, silent)}
          <button type="button" data-reset-options class="justify-self-start text-xs text-signal-ink hover:underline">Reset adjustments</button>
        </div>
      </details>
    </div>`;
}

function webpMode(state: GroupState) {
  return `
    <fieldset>
      <legend class="eyebrow mb-1">WebP output</legend>
      <div class="seg grid-cols-2">
        <label><input type="radio" name="webp-mode" data-webp-mode value="animated" ${state.options.stillFrame ? '' : 'checked'} />Animated</label>
        <label><input type="radio" name="webp-mode" data-webp-mode value="still" ${state.options.stillFrame ? 'checked' : ''} />Still frame</label>
      </div>
      <p class="mt-2 text-xs text-muted">${state.options.stillFrame ? 'Choose a frame next to each file.' : 'Use Trim next to a file to animate just part of it.'}</p>
    </fieldset>`;
}

function formatPicker(config: AppConfig, type: MediaType, state: GroupState, silent = false) {
  const formats = formatsFor(config.catalog, type);
  const groups = new Map<string, FormatOption[]>();
  formats.forEach((format) => {
    if (silent && format.mediaType === 'audio') return;
    const kind = type === 'image' ? 'image' : isAnimation(type, format.id) ? 'animation' : format.mediaType;
    const list = groups.get(kind) || [];
    list.push(format);
    groups.set(kind, list);
  });
  const ordered = [...groups.entries()].sort(([a], [b]) => (a === type ? -1 : b === type ? 1 : 0));
  return `
    <fieldset>
      <legend class="eyebrow mb-2.5">Convert to</legend>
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
      <legend class="eyebrow mb-1">Preset</legend>
      <div class="seg" style="grid-template-columns: repeat(${presets.length}, minmax(0, 1fr))" role="radiogroup" aria-label="Quality preset">
        ${presets
          .map((id) => {
            const preset = presetById(config.catalog, id);
            return `
          <label>
            <input type="radio" name="preset-${type}" value="${escapeHTML(id)}" ${state.preset === id ? 'checked' : ''} data-preset="${type}" />
            <span>${escapeHTML(preset?.label || id)}</span>
            <span class="text-[11px] font-normal text-faint">${escapeHTML(presetHint(config, id, type, state.targetFormat, state.options))}</span>
          </label>`;
          })
          .join('')}
      </div>
    </fieldset>`;
}

export function presetHint(config: AppConfig, presetId: string, type: MediaType, formatId: string, options?: ConversionOptions) {
  const effect = presetEffectFor(config.catalog, presetId, type, formatId, options);
  const key = presetEffectKeyFor(type, formatById(config.catalog, formatId), options);
  const value = (name: string) => (typeof effect?.values?.[name] === 'number' ? Number(effect.values[name]) : 0);
  if (key === 'gif' || key === 'animatedWebp') return value('maxWidth') ? `${value('maxWidth')}px` : '';
  if (key === 'video') return value('maxHeight') ? `≤${value('maxHeight')}p` : '';
  if (key === 'image') return value('quality') ? `${value('quality')}%` : '';
  return '';
}

function advancedControls(type: MediaType, state: GroupState, config: AppConfig, silent = false) {
  const format = formatById(config.catalog, state.targetFormat);
  const opts = state.options;
  const caps = outputCapabilities(type, format, opts);
  const defaults = presetEffectFor(config.catalog, state.preset, type, state.targetFormat, opts)?.values;
  const number = (key: keyof typeof limits, unit: string, fallback = 'Auto') =>
    numberField(type, key, limits[key][0], unit, opts[key], String(defaults?.[key] ?? fallback));
  const check = (key: string, label: string, checked = Boolean(opts[key])) => `
    <label class="flex cursor-pointer items-center gap-2.5 text-sm">
      <input type="checkbox" class="checkbox" data-option="${type}:${key}" data-focus="${type}-${key}" ${checked ? 'checked' : ''} />
      ${label}
    </label>`;
  const select = (key: string, label: string, choices: [number | string, string][], value = opts[key] || '') => `
    <label class="block min-w-0">
      <span class="label">${label}</span>
      <select class="field" data-option="${type}:${key}" data-focus="${type}-${key}" ${key === 'crop' ? '' : 'data-numeric'}>
        ${choices.map(([id, text]) => `<option value="${id}" ${id === value ? 'selected' : ''}>${text}</option>`).join('')}
      </select>
    </label>`;
  const group = (title: string, fields: string[]) => fields.some(Boolean) ? `
    <fieldset class="min-w-0">
      <legend class="eyebrow mb-2">${title}</legend>
      <div class="grid grid-cols-2 gap-3">${fields.join('')}</div>
    </fieldset>` : '';
  const sections: string[] = [];
  if (caps.visual) {
    const geometry = [
      caps.video ? select('maxHeight', 'Max height', [
        ['', `Preset (${defaults?.maxHeight}p)`], ['original', 'Original'], ...[240,360,480,720,1080,1440,2160].map((h): [number, string] => [h, `${h}p`])
      ], opts.originalSize ? 'original' : opts.maxHeight || '') : number('maxWidth', 'px', 'Original'),
      select('crop', 'Center crop', [['', 'None'], ...['1:1','4:5','9:16','16:9','4:3','3:4'].map((ratio): [string, string] => [ratio, ratio])]),
      select('rotation', 'Rotate', [['', 'None'], [90, '90° right'], [180, '180°'], [270, '90° left']]),
      check('mirror', 'Mirror')
    ];
    sections.push(group('Picture', geometry));
  }
  if (caps.animation && type === 'video') {
    sections.push(group('Animation', [
      number('framerate', 'fps'),
      select('speedPercent', 'Playback speed', [25,50,75,100,125,150,200,300,400].map((v) => [v, `${v / 100}×`]), opts.speedPercent || 100),
      check('loop', 'Loop forever', opts.loop !== false)
    ]));
  }
  if (caps.video) {
    sections.push(group('Video', [
      codecSelect(type, 'videoCodec', 'Video codec', opts.videoCodec, format?.videoCodecs),
      number('framerate', 'fps', 'Original'),
      number('videoBitrate', 'kbps')
    ]));
  }
  if (caps.quality || state.targetFormat === 'webp') {
    sections.push(group('Encoding', [
      caps.quality ? number('quality', '%') : '',
      state.targetFormat === 'webp' ? check('lossless', 'Lossless WebP') : ''
    ]));
  }
  if (!silent && (caps.audio || caps.video)) {
    const fields = caps.sound ? [
      caps.video ? codecSelect(type, 'audioCodec', 'Audio codec', opts.audioCodec, format?.audioCodecs) : '',
      caps.bitrate ? number('audioBitrate', 'kbps') : '',
      select('channels', 'Channels', [['', 'Original'], [1, 'Mono'], [2, 'Stereo']]),
      caps.audio ? select('sampleRate', 'Sample rate', [['', 'Auto'], [22050, '22.05 kHz'], [32000, '32 kHz'], [44100, '44.1 kHz'], [48000, '48 kHz']]) : '',
      number('gainDb', 'dB', '0')
    ] : [];
    if (caps.video) fields.push(check('mute', 'Mute video'));
    sections.push(group('Audio', fields));
  }
  return sections.join('');
}

function numberField(type: MediaType, key: keyof typeof limits, text: string, unit: string, value: unknown, placeholder: string) {
  const id = `opt-${type}-${key}`;
  return `
    <div>
      <label class="label" for="${id}">${escapeHTML(text)} <span class="text-faint">${escapeHTML(unit)}</span></label>
      <input id="${id}" class="field num" type="number" min="${limits[key][1]}" max="${limits[key][2]}" step="1" inputmode="${key === 'gainDb' ? 'text' : 'numeric'}" data-option="${type}:${key}" value="${value !== undefined ? escapeHTML(value) : ''}" placeholder="${escapeHTML(placeholder)}" />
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

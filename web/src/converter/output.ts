import { extension, formatById, outputCapabilities, presetEffectFor, type Catalog, type MediaType } from '../catalog';
import type { UploadOptions } from '../upload';
import { timestamp } from './timing';

export type SourceInfo = { width?: number; height?: number; durationMs?: number; silent?: boolean };

export const limits = {
  maxWidth: ['Max width', 16, 10000],
  quality: ['Quality', 1, 100],
  framerate: ['Frame rate', 1, 120],
  videoBitrate: ['Video bitrate', 100, 100000],
  audioBitrate: ['Audio bitrate', 32, 320],
  gainDb: ['Gain', -24, 24]
} as const;

export function outputError(catalog: Catalog, type: MediaType, state: UploadOptions, source?: SourceInfo) {
  const format = formatById(catalog, state.targetFormat);
  if (!format?.inputs.includes(type)) return 'Choose a compatible output format.';
  if (source?.silent && format.mediaType === 'audio') return 'This file has no audio track. Choose another output.';
  for (const [key, [label, min, max]] of Object.entries(limits)) {
    const value = state.options[key];
    if (value !== undefined && (!Number.isInteger(value) || Number(value) < min || Number(value) > max)) {
      return `${label} must be a whole number from ${min} to ${max}.`;
    }
  }
  return '';
}

export function describeOutput(catalog: Catalog, type: MediaType, state: UploadOptions, source?: SourceInfo) {
  const { targetFormat, preset, options } = state;
  const format = formatById(catalog, targetFormat);
  const caps = outputCapabilities(type, format, options);
  const defaults = presetEffectFor(catalog, preset, type, targetFormat, options)?.values;
  const parts: string[] = [];
  if (caps.visual) {
    if (caps.timing === 'frame') parts.push(`Frame at ${timestamp(Number(options.startMs || 0))}`);
    if (options.rotation) parts.push(`${options.rotation}°`);
    if (options.mirror) parts.push('Mirrored');
    if (options.crop) parts.push(`${options.crop} crop`);
    const height = options.maxHeight || defaults?.maxHeight;
    const width = options.maxWidth || defaults?.maxWidth;
    if (caps.video && height && !options.originalSize) parts.push(`≤${height}p`);
    else if (width) parts.push(`≤${width}px wide`);
    else if (!options.crop) parts.push('Original size');
    if (caps.animation && type === 'video') {
      parts.push(`${options.framerate || defaults?.framerate} fps`, options.loop === false ? 'Play once' : 'Loop');
      if (options.speedPercent) parts.push(`${Number(options.speedPercent) / 100}×`);
    }
    if (caps.video && options.framerate) parts.push(`${options.framerate} fps`);
    if (options.videoCodec) parts.push(String(options.videoCodec).toUpperCase());
    if (options.videoBitrate) parts.push(`${options.videoBitrate} kbps video`);
    if (options.lossless) parts.push('Lossless');
    if (caps.quality) parts.push(`${options.quality || defaults?.quality}% quality`);
    if (caps.video && (options.mute || source?.silent)) parts.push('No audio');
  }
  if (caps.sound && !source?.silent) {
    if (options.audioCodec) parts.push(String(options.audioCodec).toUpperCase());
    if (options.audioBitrate) parts.push(`${options.audioBitrate} kbps audio`);
    if (options.channels) parts.push(options.channels === 1 ? 'Mono' : 'Stereo');
    if (options.sampleRate) parts.push(`${options.sampleRate} Hz`);
    if (options.gainDb) parts.push(`${options.gainDb} dB`);
    if (caps.audio && !parts.length) parts.push('Original channels · Auto sample rate');
  }
  if (caps.timing === 'clip' && (options.startMs || options.endMs)) {
    parts.unshift(`${timestamp(Number(options.startMs || 0))} – ${options.endMs ? timestamp(Number(options.endMs)) : 'End'}`);
  }
  return parts.join(' · ');
}

// Read metadata locally. A missing browser decoder must not block FFmpeg.
export function inspectSource(file: File, type: MediaType): Promise<SourceInfo> {
  const gif = extension(file.name) === 'gif' || file.type === 'image/gif';
  if (extension(file.name) === 'svg' || file.type === 'image/svg+xml') return Promise.resolve({});
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = type === 'image' || gif ? new Image() : document.createElement(type);
    const finish = (info: SourceInfo) => {
      clearTimeout(timer);
      el.onerror = null;
      URL.revokeObjectURL(url);
      if (el instanceof HTMLMediaElement) {
        el.onloadedmetadata = null;
        el.removeAttribute('src');
        el.load();
      }
      resolve(info);
    };
    const timer = setTimeout(() => finish({}), 5000);
    el.onerror = () => finish({});
    if (el instanceof HTMLImageElement) {
      el.onload = () => finish({ width: el.naturalWidth, height: el.naturalHeight, silent: gif });
    } else {
      el.preload = 'metadata';
      el.onloadedmetadata = () => finish({
        durationMs: Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : undefined,
        width: el instanceof HTMLVideoElement ? el.videoWidth : undefined,
        height: el instanceof HTMLVideoElement ? el.videoHeight : undefined
      });
    }
    el.src = url;
  });
}

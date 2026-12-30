import type { ConversionOptions } from '../catalog';
import { openModal } from '../ui/modal';

export function frameBounds(width: number, height: number, options: ConversionOptions) {
  if (options.rotation === 90 || options.rotation === 270) [width, height] = [height, width];
  const [w, h] = String(options.crop || '').split(':').map(Number);
  if (w && h) {
    [width, height] = [Math.min(width, height * w / h), Math.min(height, width * h / w)];
  }
  return { width, height };
}

// A local composition preview. The server still encodes from the original full-resolution file.
export function previewFraming(file: File, video: boolean, options: ConversionOptions) {
  const source = video ? document.createElement('video') : new Image();
  const url = URL.createObjectURL(file);
  openModal({
    title: 'Framing preview',
    description: file.name,
    body: `
      <p class="text-sm text-muted" role="status">Loading preview…</p>
      <canvas class="mx-auto max-h-[52vh] max-w-full rounded-md bg-sunken" hidden></canvas>
      <p class="mt-3 text-xs text-muted">Shows the crop and orientation${video ? ' at the selected start time' : ''}. Compression and final resolution are applied during conversion.</p>`,
    onOpen(form) {
      const canvas = form.querySelector('canvas')!;
      const status = form.querySelector<HTMLElement>('[role="status"]')!;
      const unavailable = () => { status.textContent = 'This browser cannot preview the source. You can still convert it.'; };
      const draw = () => {
        const [width, height] = source instanceof HTMLVideoElement
          ? [source.videoWidth, source.videoHeight] : [source.naturalWidth, source.naturalHeight];
        const ctx = canvas.getContext('2d');
        if (!width || !height || !ctx) return unavailable();
        const bounds = frameBounds(width, height, options);
        const scale = Math.min(1, 1200 / Math.max(bounds.width, bounds.height));
        canvas.width = Math.max(1, Math.round(bounds.width * scale));
        canvas.height = Math.max(1, Math.round(bounds.height * scale));
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.scale(options.mirror ? -scale : scale, scale);
        ctx.rotate(Number(options.rotation || 0) * Math.PI / 180);
        ctx.drawImage(source, -width / 2, -height / 2);
        canvas.hidden = false;
        status.hidden = true;
      };
      source.onerror = unavailable;
      if (source instanceof HTMLVideoElement) {
        source.muted = true;
        source.playsInline = true;
        source.onloadeddata = () => {
          if (options.startMs) source.currentTime = Number(options.startMs) / 1000;
          else draw();
        };
        source.onseeked = draw;
      } else source.onload = draw;
      source.src = url;
    },
    onClose() {
      source.removeAttribute('src');
      if (source instanceof HTMLVideoElement) source.load();
      URL.revokeObjectURL(url);
    }
  });
}

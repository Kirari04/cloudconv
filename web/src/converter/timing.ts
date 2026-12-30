import { closeModal, openModal } from '../ui/modal';

export type Selection = { startMs: number; endMs?: number };

export function timestamp(ms: number) {
  const pad = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(ms / 3600000);
  return `${hours ? hours + ':' : ''}${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${String(ms % 1000).padStart(3, '0')}`;
}

export function parseTimestamp(raw: string) {
  const text = raw.trim();
  if (!/^(?:\d+:){0,2}\d+(?:[.,]\d{1,3})?$/.test(text)) return NaN;
  const [whole, fraction = ''] = text.split(/[.,]/);
  const parts = whole.split(':').map(Number);
  if (parts.slice(1).some((value) => value >= 60)) return NaN;
  const ms = parts.reduce((total, part) => total * 60 + part, 0) * 1000 + Number(fraction.padEnd(3, '0'));
  return Number.isSafeInteger(ms) ? ms : NaN;
}

export function readSelection(start: string, end: string, durationMs?: number): Selection {
  const startMs = parseTimestamp(start);
  const endMs = end.trim() ? parseTimestamp(end) : undefined;
  if (!Number.isFinite(startMs) || (endMs !== undefined && !Number.isFinite(endMs))) {
    throw new Error('Enter seconds or a time like 01:23.450.');
  }
  if (endMs !== undefined && endMs <= startMs) throw new Error('End must be after start.');
  if (durationMs && (startMs >= durationMs || (endMs ?? 0) > durationMs)) {
    throw new Error(`Choose a time within the file. It ends at ${timestamp(durationMs)}.`);
  }
  return endMs === undefined ? { startMs } : { startMs, endMs };
}

export function editTiming(file: File, audio: boolean, still: boolean, selection: Selection, save: (value: Selection) => void) {
  const tag = audio ? 'audio' : 'video';
  const field = (name: string, label: string, value?: number) => `
    <div class="min-w-0">
      <label class="label" for="timing-${name}">${label}</label>
      <input class="field num" id="timing-${name}" type="text" autocomplete="off" placeholder="${name === 'end' ? 'End of file' : '00:00.000'}" value="${value === undefined ? '' : timestamp(value)}" />
      ${still ? '' : `<button type="button" class="mt-1.5 text-xs font-medium text-signal-ink hover:underline" data-mark="${name}" aria-label="Set ${name} to playhead" disabled>Set to playhead</button>`}
    </div>`;
  let player: HTMLMediaElement;
  let url: string;
  let duration: number | undefined;
  let previewEnd: number | undefined;
  let frame = 0;
  const read = (form: HTMLFormElement) => readSelection(
    form.querySelector<HTMLInputElement>('#timing-start')!.value,
    form.querySelector<HTMLInputElement>('#timing-end')?.value || '',
    duration
  );
  openModal({
    title: still ? 'Choose frame' : 'Trim clip',
    description: file.name,
    submitText: still ? 'Use frame' : 'Apply trim',
    body: `
      <div class="grid min-w-0 gap-4">
        <div data-player class="min-w-0">
          <${tag} class="w-full rounded-lg ${audio ? '' : 'max-h-[36vh] bg-black'}" controls playsinline preload="auto"></${tag}>
          <div class="mt-2 flex items-center justify-between gap-2 text-xs">
            <span class="num text-muted" data-clock>Loading preview…</span>
            <div class="flex gap-1">
              <button type="button" class="btn btn-secondary btn-sm" data-nudge="-100" disabled>−0.1s</button>
              <button type="button" class="btn btn-secondary btn-sm" data-nudge="100" disabled>+0.1s</button>
            </div>
          </div>
        </div>
        <p data-fallback class="notice notice-warn text-sm" hidden>This browser can't preview the file. Enter the time below to convert it.</p>
        <div class="grid min-w-0 gap-3 ${still ? '' : 'grid-cols-2'}">
          ${field('start', still ? 'Frame position' : 'Start', selection.startMs)}
          ${still ? '' : field('end', 'End', selection.endMs)}
        </div>
        <p class="text-xs text-muted">Enter seconds or mm:ss.sss.${still ? ' Scrub or pause the preview to pick a frame.' : ' Leave End blank to keep the rest.'}</p>
        <div class="flex flex-wrap items-center gap-2">
          ${still ? ['First', 'Middle', 'Last'].map((text, i) => `<button class="btn btn-secondary btn-sm" type="button" data-position="${i}" disabled>${text}</button>`).join('') :
            `<button type="button" class="btn btn-secondary btn-sm" data-play-clip disabled><i data-lucide="play"></i>Play selection</button>
             <span data-length class="num text-xs text-muted"></span>
             <button type="button" class="btn btn-ghost btn-sm ml-auto" data-reset>Reset</button>`}
        </div>
      </div>`,
    onOpen(form) {
      player = form.querySelector<HTMLMediaElement>(tag)!;
      const start = form.querySelector<HTMLInputElement>('#timing-start')!;
      const end = form.querySelector<HTMLInputElement>('#timing-end');
      const clock = form.querySelector<HTMLElement>('[data-clock]')!;
      const length = form.querySelector<HTMLElement>('[data-length]');
      const error = form.querySelector<HTMLElement>('[data-modal-error]')!;
      const now = () => Math.min(Math.round(player.currentTime * 1000), duration ?? Infinity);
      const position = () => Math.min(now(), (duration ?? Infinity) - 1);
      const refresh = () => {
        error.hidden = true;
        if (!length) return;
        const from = parseTimestamp(start.value);
        const to = end?.value.trim() ? parseTimestamp(end.value) : duration;
        length.textContent = to && to > from ? timestamp(to - from) : '';
      };
      const seek = (ms: number) => {
        cancelAnimationFrame(frame);
        previewEnd = undefined;
        player.pause();
        if (duration && ms >= 0 && ms <= duration) player.currentTime = ms / 1000;
      };
      const pick = (ms: number) => {
        seek(ms);
        if (still) start.value = timestamp(ms);
        refresh();
      };
      const update = () => {
        if (!duration) return;
        clock.textContent = `${timestamp(now())} / ${timestamp(duration)}`;
        if (still && document.activeElement !== start) start.value = timestamp(position());
        if (previewEnd !== undefined && now() >= previewEnd) seek(previewEnd);
      };
      const tick = () => {
        update();
        if (!player.paused) frame = requestAnimationFrame(tick);
      };
      player.addEventListener('playing', () => {
        cancelAnimationFrame(frame);
        tick();
      });
      player.addEventListener('loadedmetadata', () => {
        if (!Number.isFinite(player.duration) || player.duration <= 0) return;
        duration = Math.ceil(player.duration * 1000 - 1e-6);
        form.querySelectorAll<HTMLButtonElement>('[data-nudge],[data-position],[data-mark],[data-play-clip]').forEach((button) => button.disabled = false);
        seek(parseTimestamp(start.value));
        update();
        refresh();
      });
      player.addEventListener('error', () => {
        form.querySelector<HTMLElement>('[data-player]')!.hidden = true;
        form.querySelector<HTMLElement>('[data-fallback]')!.hidden = false;
        form.querySelectorAll<HTMLElement>('[data-position],[data-mark],[data-play-clip]').forEach((el) => el.hidden = true);
      });
      for (const event of ['seeking', 'seeked', 'pause']) player.addEventListener(event, update);
      for (const input of [start, end]) {
        input?.addEventListener('focus', () => player.pause());
        input?.addEventListener('input', () => {
          refresh();
          seek(parseTimestamp(input.value));
        });
      }
      form.addEventListener('click', (event) => {
        const button = (event.target as Element).closest('button');
        if (!button) return;
        const data = button.dataset;
        if ('reset' in data && end) {
          start.value = timestamp(0);
          end.value = '';
          pick(0);
        }
        if (!duration) return;
        if (data.nudge) pick(Math.max(0, Math.min(duration - 1, now() + Number(data.nudge))));
        if (data.position) pick([0, Math.floor(duration / 2), duration - 1][Number(data.position)]);
        if (data.mark && end) {
          player.pause();
          const isStart = data.mark === 'start';
          (isStart ? start : end).value = timestamp(isStart ? position() : now());
          refresh();
        }
        if ('playClip' in data) {
          try {
            const clip = read(form);
            seek(clip.startMs);
            previewEnd = clip.endMs;
            void player.play().catch(() => { previewEnd = undefined; });
          } catch (issue) {
            error.textContent = (issue as Error).message;
            error.hidden = false;
          }
        }
      });
      url = URL.createObjectURL(file);
      player.src = url;
      refresh();
    },
    onSubmit(form) {
      const value = read(form);
      if (still && !player.paused && duration) value.startMs = Math.min(duration - 1, Math.round(player.currentTime * 1000));
      closeModal();
      save(value);
    },
    onClose() {
      cancelAnimationFrame(frame);
      player.pause();
      player.removeAttribute('src');
      player.load();
      URL.revokeObjectURL(url);
    }
  });
}

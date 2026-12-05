import { escapeHTML } from './dom';
import { activateIcons } from './icons';

export type ToastTone = 'info' | 'error';

export function toast(message: string, tone: ToastTone = 'info') {
  const root = document.querySelector<HTMLElement>('#toast-root');
  if (!root) return;
  const node = document.createElement('div');
  node.className = 'toast';
  node.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  node.innerHTML = `
    <i data-lucide="${tone === 'error' ? 'circle-alert' : 'circle-check'}" class="${tone === 'error' ? 'text-danger' : 'text-ok'}"></i>
    <p class="min-w-0 flex-1">${escapeHTML(message)}</p>
    <button type="button" class="-mr-1 -mt-0.5 opacity-60 hover:opacity-100" aria-label="Dismiss"><i data-lucide="x"></i></button>
  `;
  root.appendChild(node);
  activateIcons(node);
  const remove = () => node.remove();
  node.querySelector('button')?.addEventListener('click', remove);
  setTimeout(remove, tone === 'error' ? 7000 : 4000);
}

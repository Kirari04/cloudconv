import './styles.css';
import { loadConfig, type AppConfig } from './api';
import { logout } from './auth';
import { renderAdmin } from './admin/index';
import { renderConverter } from './converter/view';
import { renderLogin, renderSetup } from './pages/auth';
import { escapeHTML } from './ui/dom';
import { activateIcons } from './ui/icons';
import { toast } from './ui/toast';
import { brand } from './ui/shell';

export { activateIcons } from './ui/icons';

const foundAppRoot = document.querySelector<HTMLDivElement>('#app');
if (!foundAppRoot) throw new Error('App root missing');
const appRoot: HTMLDivElement = foundAppRoot;

document.addEventListener('click', async (event) => {
  const button = (event.target as HTMLElement).closest<HTMLElement>('[data-logout]');
  if (!button) return;
  event.preventDefault();
  try {
    await logout();
    window.location.href = '/';
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not sign out.', 'error');
  }
});

void boot();

async function boot() {
  let config: AppConfig;
  try {
    config = await loadConfig();
  } catch (error) {
    renderBootError(error);
    return;
  }
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/admin') {
    if (config.auth.user?.role !== 'admin') {
      renderLogin(appRoot, config, config.auth.user ? 'This account does not have admin access.' : 'Sign in with an admin account to continue.');
      if (!new URLSearchParams(window.location.search).has('next')) history.replaceState(null, '', '/admin');
      return;
    }
    await renderAdmin(appRoot, config.auth);
    return;
  }
  if (path === '/login') return renderLogin(appRoot, config);
  if (path === '/setup' || config.setupNeeded) return renderSetup(appRoot, config);
  renderConverter(appRoot, config);
}

function renderBootError(error: unknown) {
  appRoot.removeAttribute('aria-busy');
  appRoot.innerHTML = `
    <div class="wrap flex min-h-screen flex-col py-6">
      ${brand()}
      <main id="main" class="flex flex-1 items-center justify-center">
        <div class="max-w-md text-center">
          <span class="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-danger-soft text-danger"><i data-lucide="triangle-alert" class="h-5 w-5"></i></span>
          <h1 class="mt-4 text-xl font-semibold">CloudConv is not reachable</h1>
          <p class="mt-2 text-sm text-muted">${escapeHTML(error instanceof Error ? error.message : 'The server did not respond.')}</p>
          <button class="btn btn-primary mt-6" type="button" data-retry-boot><i data-lucide="rotate-cw"></i>Try again</button>
        </div>
      </main>
    </div>`;
  activateIcons(appRoot);
  appRoot.querySelector('[data-retry-boot]')?.addEventListener('click', () => window.location.reload());
}

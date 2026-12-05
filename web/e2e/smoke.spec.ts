import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import path from 'node:path';

const email = 'admin@example.com';
const password = 'password123';
const image = path.resolve('testdata/test5.jpg');

async function ensureAdmin(request: APIRequestContext) {
  const config = await (await request.get('/api/config')).json();
  if (config.setupNeeded) {
    await request.post('/api/setup', { data: { email, password, setupToken: 'playwright-token' } });
  }
}

async function signIn(page: Page) {
  await page.goto('/login?next=/admin');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/admin');
}

test.beforeEach(async ({ request }) => {
  await ensureAdmin(request);
});

test('loads the CloudConv app shell', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('body')).toContainText('CloudConv');
  await expect(page.getByRole('heading', { name: 'Convert video, audio and images' })).toBeVisible();
});

test('login shows server errors inline', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill('wrong-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test('converts a file, then restores the result after reload', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('#file-input', image);
  const row = page.locator('[data-row]').filter({ hasText: 'test5.jpg' });
  await expect(row).toBeVisible();

  await page.locator('label.fmt').filter({ has: page.getByText('png', { exact: true }) }).click();
  await expect(row).toContainText('PNG');
  await page.getByRole('button', { name: 'Convert 1 file' }).first().click();

  await expect(row.getByText('Done')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Output', exact: true })).toHaveCount(0);
  const download = row.getByRole('link', { name: /Download/ });
  await expect(download).toHaveAttribute('href', /\/download\//);

  await page.reload();
  const restored = page.locator('[data-row]').filter({ hasText: 'test5.jpg' });
  await expect(restored.getByText('Done')).toBeVisible();
  await restored.getByRole('button', { name: /Remove test5\.jpg/ }).click();
  await expect(page.getByRole('heading', { name: 'Convert video, audio and images' })).toBeVisible();
});

test('survives a lost completion response without uploading again, then downloads', async ({ page }) => {
  let uploadStarts = 0;
  let completions = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/uploads') uploadStarts += 1;
  });
  // The server creates the job, but the browser never sees the answer.
  await page.route('**/api/uploads/*/complete*', async (route) => {
    completions += 1;
    if (completions === 1) {
      await route.fetch();
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });
  await page.goto('/');
  await page.setInputFiles('#file-input', image);
  await page.getByRole('button', { name: 'Convert 1 file' }).first().click();
  const row = page.locator('[data-row]').filter({ hasText: 'test5.jpg' });
  await expect(row.getByText('Done')).toBeVisible({ timeout: 60_000 });
  expect(completions).toBeGreaterThanOrEqual(2);
  expect(uploadStarts).toBe(1);
  await expect(row).toContainText('Kept until');

  const downloadEvent = page.waitForEvent('download');
  await row.getByRole('link', { name: /Download/ }).click();
  expect((await downloadEvent).suggestedFilename()).toMatch(/^test5\./);
  await row.getByRole('button', { name: /Remove test5\.jpg/ }).click();
});

test('resumes an interrupted upload when the same file is selected again', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept());
  // Fail every chunk so the session exists server-side but never completes.
  await page.route('**/api/uploads/*/chunks/*', (route) => route.abort('connectionreset'));
  await page.goto('/');
  await page.setInputFiles('#file-input', image);
  await page.getByRole('button', { name: 'Convert 1 file' }).first().click();
  const row = page.locator('[data-row]').filter({ hasText: 'test5.jpg' });
  await expect(row.getByText('Reconnecting', { exact: true })).toBeVisible();
  // The resumable session is persisted before the first chunk is sent.
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cloudconv.queue.v1') || '')).toContain('"uploadId"');

  await page.reload();
  await expect(page.getByText(/upload was interrupted/)).toBeVisible();
  await expect(row.getByText('Interrupted')).toBeVisible();
  await page.unroute('**/api/uploads/*/chunks/*');

  await page.setInputFiles('#file-input', image);
  await expect(row.getByText('Done')).toBeVisible({ timeout: 60_000 });
  await row.getByRole('button', { name: /Remove test5\.jpg/ }).click();
});

test('flags unsupported files and supports keyboard shortcuts', async ({ page, isMobile }) => {
  await page.goto('/');
  await page.setInputFiles('#file-input', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  const row = page.locator('[data-row]').filter({ hasText: 'notes.txt' });
  await expect(row.getByText('Unsupported file type')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Output', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Convert \d+ file/ })).toHaveCount(0);

  if (!isMobile) {
    await page.keyboard.press('?');
    const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }

  await row.focus();
  await page.keyboard.press('Delete');
  await expect(row).toHaveCount(0);
});

test('admin console navigates sections and filters', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Admin sections' });
  await nav.getByRole('link', { name: 'Users' }).click();
  await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible();
  await expect(page).toHaveURL(/#users$/);
  await expect(page.locator('table').getByText(email)).toBeVisible();

  await page.getByRole('searchbox', { name: 'Search users' }).fill('nobody-here');
  await page.getByRole('searchbox', { name: 'Search users' }).press('Enter');
  await expect(page.getByText('No users match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await expect(page.locator('table').getByText(email)).toBeVisible();

  await nav.getByRole('link', { name: 'Jobs' }).click();
  await expect(page.getByRole('heading', { name: 'Jobs' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Status' }).selectOption('removed');
  await expect(page.getByText('No jobs match these filters')).toBeVisible();

  await nav.getByRole('link', { name: 'Settings' }).click();
  const queue = page.getByLabel('Queue limit');
  await queue.fill('0');
  await expect(page.getByText('1 unsaved change')).toBeVisible();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Must be at least 1.')).toBeVisible();
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByLabel('Queue limit')).toHaveValue('100');
});

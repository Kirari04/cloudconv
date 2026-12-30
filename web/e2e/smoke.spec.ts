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

test('picks a still from a local video and keeps the trim separate', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('#file-input', path.resolve('testdata/test5.webm'));
  const row = page.locator('[data-row]').filter({ hasText: 'test5.webm' });
  await page.locator('label.fmt').filter({ hasText: /^\s*webp\s*$/i }).click();
  await row.getByRole('button', { name: 'Trim' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Start', { exact: true }).fill('1.5');
  await dialog.getByLabel('End', { exact: true }).fill('1');
  await dialog.getByRole('button', { name: 'Apply trim' }).click();
  await expect(dialog.getByRole('alert')).toContainText('End must be after start');
  await dialog.getByLabel('End', { exact: true }).fill('3');
  await dialog.getByRole('button', { name: 'Apply trim' }).click();
  await expect(row).toContainText('00:01.500 – 00:03.000');
  await page.locator('label').filter({ hasText: /^Still frame$/ }).click();
  await row.getByRole('button', { name: 'Choose frame' }).click();
  const position = dialog.getByLabel('Frame position');
  await dialog.getByRole('button', { name: 'Middle' }).click();
  await expect(position).toHaveValue(/^00:23\./);
  await dialog.getByRole('button', { name: 'First' }).click();
  await dialog.getByRole('button', { name: '+0.1s', exact: true }).click();
  await expect(position).toHaveValue('00:00.100');
  await position.fill('00:02.375');
  await dialog.getByRole('button', { name: 'Use frame' }).click();
  await expect(row).toContainText('00:02.375');
  await page.locator('label').filter({ hasText: /^Animated$/ }).click();
  await expect(row).toContainText('00:01.500 – 00:03.000');
  await page.locator('label').filter({ hasText: /^Still frame$/ }).click();
  await page.getByText('Fine-tune', { exact: true }).click();
  await page.getByLabel('Lossless WebP').check();
  await expect(page.getByText('Loop forever')).toHaveCount(0);
  const completed = page.waitForRequest((req) => req.method() === 'POST' && req.url().includes('/complete'));
  await page.getByRole('button', { name: 'Convert 1 file' }).first().click();
  const body = (await completed).postDataJSON();
  expect(body.options).toMatchObject({ startMs: 2375, stillFrame: true, lossless: true });
  expect(body.options.endMs).toBeUndefined();
  await expect(row.getByText('Done')).toBeVisible({ timeout: 60_000 });
  await row.getByRole('button', { name: /Preview/ }).click();
  await expect(row.locator('img')).toHaveJSProperty('naturalWidth', 1024);

  let newUploads = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/uploads') newUploads++;
  });
  await row.getByRole('button', { name: /Change settings/ }).click();
  await page.locator('label').filter({ hasText: /^Animated$/ }).click();
  await expect(row.last()).toContainText('00:01.500 – 00:03.000');
  await page.getByLabel('Playback speed').selectOption('200');
  const animated = page.waitForRequest((req) => req.method() === 'POST' && req.url().includes('/complete'));
  await page.getByRole('button', { name: 'Convert 1 file' }).first().click();
  expect((await animated).postDataJSON().options).toMatchObject({ startMs: 1500, endMs: 3000, speedPercent: 200, loop: true });
  await expect(row.getByText('Done')).toHaveCount(2, { timeout: 60_000 });
  expect(newUploads).toBe(0);
});

test('exports two independent results from one upload', async ({ page }) => {
  const starts: string[] = [];
  const outputs: { targetFormat: string; options: Record<string, unknown> }[] = [];
  page.on('request', (req) => {
    if (req.method() !== 'POST') return;
    if (new URL(req.url()).pathname === '/api/uploads') starts.push(req.url());
    if (req.url().includes('/complete')) outputs.push(req.postDataJSON());
  });
  await page.goto('/');
  await page.setInputFiles('#file-input', path.resolve('testdata/test5.webm'));
  const rows = page.locator('[data-row]');
  const format = (id: string) => page.locator(`label.fmt:has(input[value="${id}"])`);
  await expect(rows.first()).toContainText('1024 × 576');
  await format('png').click();
  await page.getByText('Fine-tune', { exact: true }).click();
  await page.getByLabel('Center crop').selectOption('1:1');
  await page.getByLabel('Rotate').selectOption('90');
  await expect(page.locator('[data-option="video:quality"]')).toHaveCount(0);
  await rows.first().getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByRole('dialog').locator('canvas')).toHaveJSProperty('width', 576);
  await page.keyboard.press('Escape');
  expect(starts).toHaveLength(0);
  await rows.first().getByRole('button', { name: /Add another output/ }).click();
  await format('wav').click();
  await page.getByRole('combobox', { name: 'Channels', exact: true }).selectOption('1');
  await page.getByLabel('Sample rate').selectOption('22050');
  await expect(page.locator('[data-option="video:audioBitrate"]')).toHaveCount(0);
  await expect(rows.first()).toContainText('1:1 crop');
  await expect(rows.last()).toContainText('Mono');
  await page.getByRole('button', { name: 'Batch settings', exact: true }).click();
  await expect(rows.last()).toContainText('WAV');
  await page.locator('[data-start]:visible').click();
  await expect(rows.getByText('Done', { exact: true })).toHaveCount(2, { timeout: 60_000 });
  expect(starts).toHaveLength(1);
  expect(outputs.map((o) => o.targetFormat)).toEqual(['png', 'wav']);
  expect(outputs[0].options).toMatchObject({ rotation: 90, crop: '1:1' });
  expect(outputs[1].options).toMatchObject({ channels: 1, sampleRate: 22050 });
  expect(outputs[1].options.crop).toBeUndefined();
  await rows.first().getByRole('button', { name: /Preview/ }).click();
  await expect(rows.first().locator('img')).toHaveJSProperty('naturalWidth', 576);
});

test('overrides one file and restores batch defaults before uploading', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('#file-input', [image, path.resolve('testdata/test5.png')]);
  const rows = page.locator('[data-row]');
  await rows.last().getByRole('button', { name: /Customize output/ }).click();
  await page.locator('label.fmt:has(input[value="webp"])').click();
  await expect(rows.first()).toContainText('JPG');
  await expect(rows.last()).toContainText('WEBP');
  await page.getByRole('button', { name: 'Reset to batch settings' }).click();
  await expect(rows.last()).toContainText('JPG');
  await page.getByText('Fine-tune', { exact: true }).click();
  await page.locator('[data-option="image:maxWidth"]').fill('10');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('alert')).toContainText('Max width');
  await page.getByRole('button', { name: 'Reset adjustments' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

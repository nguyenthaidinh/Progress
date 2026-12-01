import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const READER = process.env.LIOOPS_OBSERVER_STATIC === '1' ? '/vi/observe/' : '/observe/?lang=vi';
const log = (text = 'Check the tests') => {
  const timestamp = new Date().toISOString();
  return [
    { type: 'session_meta', payload: { id: 'observer-fixture', cwd: 'F:\\Projects\\Observer shop' } },
    { type: 'turn_context', payload: { model: 'fixture-model' } },
    { type: 'event_msg', payload: { type: 'user_message', message: text } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'PRIVATE_REASONING' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ file_path: 'README.md' }) } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 80000, output_tokens: 2000 }, last_token_usage: { total_tokens: 20000 }, model_context_window: 100000 } } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Completed. token=super-secret-value' } },
  ].map(r => JSON.stringify({ timestamp, ...r })).join('\n') + '\n';
};

test('folder cards copy the default Windows path and support manual copy if blocked', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'Win32' });
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text: string) {
        if (text.endsWith('projects')) throw new DOMException('Clipboard blocked', 'NotAllowedError');
        sessionStorage.setItem('fixture-copied-path', text);
      },
    } });
    Object.defineProperty(navigator, 'userActivation', { value: {
      get isActive() { return !sessionStorage.getItem('fixture-expired-activation'); },
    } });
    Object.defineProperty(window, 'showDirectoryPicker', { value: async (options: { id: string; mode: string }) => {
      sessionStorage.setItem('fixture-picker', JSON.stringify({
        ...options, clipboard: sessionStorage.getItem('fixture-copied-path'),
      }));
      throw new DOMException('Picker cancelled', 'AbortError');
    } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(READER);
  const codex = page.getByRole('group', { name: 'Codex', exact: true });
  const claude = page.getByRole('group', { name: 'Claude', exact: true });
  const codexPath = codex.getByRole('textbox', { name: /Đường dẫn mặc định/ });
  const claudePath = claude.getByRole('textbox', { name: /Đường dẫn mặc định/ });
  await expect(codexPath).toHaveValue(String.raw`%USERPROFILE%\.codex\sessions`);
  await expect(claudePath).toHaveValue(String.raw`%USERPROFILE%\.claude\projects`);
  await expect(codex.locator('b')).toHaveAttribute('translate', 'no');
  await codex.getByRole('button', { name: 'Sao chép đường dẫn' }).click();
  await expect(codex.getByRole('status')).toHaveText('Đã sao chép đường dẫn.');
  expect(await page.evaluate(() => sessionStorage.getItem('fixture-copied-path'))).toBe(String.raw`%USERPROFILE%\.codex\sessions`);
  await page.evaluate(() => sessionStorage.removeItem('fixture-copied-path'));
  await codex.getByRole('button', { name: 'Sao chép và chọn' }).click();
  await expect(page.locator('.ob-feedback')).toContainText('Đã hủy chọn');
  const picker = await page.evaluate(() => sessionStorage.getItem('fixture-picker'));
  expect(JSON.parse(picker!)).toEqual({ id: 'lioops-codex-logs', mode: 'read', clipboard: String.raw`%USERPROFILE%\.codex\sessions` });
  await page.evaluate(() => {
    sessionStorage.removeItem('fixture-picker');
    sessionStorage.setItem('fixture-expired-activation', '1');
  });
  await codex.getByRole('button', { name: 'Sao chép và chọn' }).click();
  await expect(codex.getByRole('status')).toContainText('Đã sao chép. Bấm Chọn thư mục');
  expect(await page.evaluate(() => sessionStorage.getItem('fixture-picker'))).toBeNull();

  await claude.getByRole('button', { name: 'Sao chép và chọn' }).click();
  await expect(claudePath).toBeFocused();
  expect(await claudePath.evaluate((field: HTMLInputElement) =>
    field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0))).toBe(String.raw`%USERPROFILE%\.claude\projects`);
  expect(await page.evaluate(() => sessionStorage.getItem('fixture-picker'))).toBeNull();
  expect(await page.locator('.ob-app').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

  await codex.getByText('Tìm thư mục từ cuộc chat Codex', { exact: true }).click();
  const transcript = codex.getByRole('textbox', { name: 'Dán đường dẫn cuộc chat' });
  await transcript.fill('codex://threads/example');
  await expect(codex.getByText('Hãy dán đường dẫn tới file rollout .jsonl do Codex sao chép.')).toBeVisible();
  await transcript.fill(String.raw`D:\AI data\sessions\2026\12\01\rollout-example.jsonl`);
  await expect(codex.getByRole('textbox', { name: /Thư mục nhật ký tìm được/ })).toHaveValue(String.raw`D:\AI data\sessions`);
  await page.evaluate(() => sessionStorage.removeItem('fixture-expired-activation'));
  await codex.getByRole('button', { name: 'Sao chép và chọn' }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-picker') || '{}').clipboard))
    .toBe(String.raw`D:\AI data\sessions`);
});

test('a browser without persistent folder access can view a folder locally for one visit', async ({ page, baseURL }, testInfo) => {
  const outbound: string[] = [];
  const origin = new URL(baseURL!).origin;
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'GET' || url.origin !== origin || /\/(?:api|v1)(?:\/|$)/.test(url.pathname) || url.href.includes('ONE-VISIT-LOG')) {
      outbound.push(request.url());
    }
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', { value: undefined });
  });
  const directory = testInfo.outputPath('sessions');
  const excluded = path.join(directory, 'credentials');
  await mkdir(excluded, { recursive: true });
  await writeFile(path.join(directory, 'rollout-fixture.jsonl'), log('ONE-VISIT-LOG'));
  await writeFile(path.join(excluded, 'rollout-ignored.jsonl'), log('EXCLUDED-DIRECTORY').replace('observer-fixture', 'excluded-fixture'));

  await page.goto(READER);
  await expect(page.getByRole('button', { name: 'Chọn thư mục Codex' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Xem thư mục một lần' })).toBeEnabled();
  await page.locator('.ob-directory-input').setInputFiles(directory);
  await expect(page.locator('.ob-session')).toHaveCount(1);
  await expect(page.locator('.ob-messages')).toContainText('ONE-VISIT-LOG');
  await expect(page.locator('.ob-app')).toContainText('Xem một lần · chọn lại để cập nhật');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Xem thư mục một lần' })).toBeEnabled();
  await expect(page.locator('.ob-session')).toHaveCount(0);
  expect(outbound).toEqual([]);
});

test('observer imports logs locally, renders real session data in 3D and never calls a backend API', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [], api: string[] = [];
  page.on('pageerror', e => { errors.push(e.message); console.error('Observer page error:', e.message); });
  page.on('request', r => { if (/(?:^|\/)(?:api|stream|event|hook)(?:\/|$)/.test(new URL(r.url()).pathname)) api.push(r.url()); });
  await page.addInitScript(() => { localStorage.setItem('office-tips', 'seen'); localStorage.setItem('office-quality', 'low'); });
  await page.goto(READER);
  await expect(page.getByRole('heading', { name: 'AI của bạn, nhìn là rõ.' })).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  const malicious = '<img src="/api/tasks" onerror="window.INJECTED=true"> Check the tests';
  await page.locator('.ob-file-input').setInputFiles([{ name: 'rollout-fixture.jsonl', mimeType: 'application/json', buffer: Buffer.from(log(malicious)) }, { name: 'credentials.jsonl', mimeType: 'application/json', buffer: Buffer.from('DO_NOT_READ') }]);
  await expect(page.locator('.ob-session')).toHaveCount(1);
  await expect(page.locator('.ob-metrics')).toContainText('80%');
  await expect(page.locator('.ob-metrics')).toContainText('80.000');
  await expect(page.locator('.ob-messages')).toContainText(malicious);
  await expect(page.locator('.ob-app')).not.toContainText('PRIVATE_REASONING');
  await expect(page.locator('.ob-app')).not.toContainText('super-secret-value');
  expect(await page.evaluate(() => (window as unknown as { INJECTED?: boolean }).INJECTED)).toBeUndefined();
  await page.getByRole('button', { name: 'Văn phòng 3D', exact: true }).click();
  const office = page.frameLocator('iframe');
  await expect(office.locator('#stage canvas')).toBeVisible({ timeout: 90_000 });
  await expect(office.locator('#rail-list')).toContainText('Observer shop', { timeout: 60_000 });
  await expect(office.locator('#rail-list')).not.toContainText('shop-api');
  await expect(office.locator('#btn-give-work')).toBeHidden();
  await office.locator('#rail-list .ri').first().click();
  await expect(office.locator('#ds-body')).toContainText('Completed');
  await expect(office.locator('#ds-actions [data-ai-work]')).toHaveCount(0);
  await office.locator('#dr-session [data-close]').click();
  await page.screenshot({ path: test.info().outputPath('observer-desktop.png') });
  await page.getByRole('button', { name: 'Các phiên', exact: true }).click();
  await expect(page.locator('iframe')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.locator('.ob-app').evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('observer-phone.png') });
  await page.getByRole('button', { name: 'Ngắt và xóa dữ liệu đang xem', exact: true }).click();
  await expect(page.locator('.ob-session')).toHaveCount(0);
  await expect(page.locator('.ob-app')).not.toContainText('Observer shop');
  expect(api).toEqual([]); expect(errors).toEqual([]);
});

test('folder observation refreshes changed logs, preserves selection on cancel and clears on revoked permission', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript((initial) => {
    const fixture = window as unknown as { logText: string; modified: number; permission: PermissionState; cancel: boolean; pickerMode?: string };
    fixture.logText = initial; fixture.modified = Date.now(); fixture.permission = 'granted'; fixture.cancel = false;
    Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: async (options: { mode: string }) => {
      fixture.pickerMode = options.mode;
      if (fixture.cancel) throw new DOMException('Cancelled', 'AbortError');
      return { name: 'sessions', kind: 'directory', queryPermission: async () => fixture.permission, async *values() {
        yield { name: 'rollout-fixture.jsonl', kind: 'file', getFile: async () => new File([fixture.logText], 'rollout-fixture.jsonl', { lastModified: fixture.modified }) };
        yield { name: 'auth.json', kind: 'file', getFile: () => { throw new Error('Credential file must not be read'); } };
      } };
    } });
  }, log('First prompt'));
  await page.goto(READER);
  await page.getByRole('button', { name: 'Chọn thư mục Codex', exact: true }).click();
  await expect(page.locator('.ob-session')).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { pickerMode: string }).pickerMode)).toBe('read');
  await page.evaluate(text => { const f = window as unknown as { logText: string; modified: number; cancel: boolean }; f.logText = text; f.modified++; f.cancel = true; }, log('Updated prompt'));
  await expect(page.locator('.ob-messages')).toContainText('Updated prompt');
  await page.getByRole('button', { name: 'Đổi thư mục Codex', exact: true }).click();
  await expect(page.locator('.ob-session')).toHaveCount(1);
  await expect(page.locator('.ob-feedback')).toContainText('Đã hủy chọn');
  await page.evaluate(() => { (window as unknown as { permission: string }).permission = 'denied'; });
  await expect(page.getByRole('group', { name: 'Codex', exact: true })).toContainText('đã bị thu hồi');
  await expect(page.locator('.ob-session')).toHaveCount(0);
});

test('public home restores both folders and controls permissions independently without uploading logs', async ({ page, baseURL }) => {
  test.skip(process.env.LIOOPS_OBSERVER_STATIC !== '1', 'Requires the public export.');
  const origin = new URL(baseURL!).origin;
  const outbound: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (!['GET', 'HEAD'].includes(request.method()) || url.origin !== origin ||
        /\/(?:api|stream|event|hook|v1)(?:\/|$)/.test(url.pathname) || url.href.includes('LOCAL-PERSISTENCE-MARKER')) {
      outbound.push(request.url());
    }
  });
  const timestamp = new Date().toISOString();
  const claudeLog = JSON.stringify({
    type: 'user', timestamp, sessionId: 'claude-persistence', cwd: '/fixture/Claude project',
    message: { content: 'CLAUDE-LOCAL-PERSISTENCE-MARKER' },
  }) + '\n';
  await page.addInitScript(({ codex, claude }) => {
    // Real Chromium handles from the browser's private filesystem survive IndexedDB serialization.
    // Chooser and permissions are deterministic controls for the test only.
    Object.defineProperties(FileSystemDirectoryHandle.prototype, {
      queryPermission: { configurable: true, value: async function (this: FileSystemDirectoryHandle) {
        return localStorage.getItem('permission-' + this.name) || 'granted';
      } },
      requestPermission: { configurable: true, value: async function (this: FileSystemDirectoryHandle, { mode }: { mode: string }) {
        if (mode !== 'read') throw new Error('Unexpected write permission request');
        localStorage.setItem('fixture-request', this.name);
        localStorage.setItem('permission-' + this.name, 'granted');
        return 'granted';
      } },
    });
    Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: async ({ id, mode }: { id: string; mode: string }) => {
      if (mode !== 'read') throw new Error('Unexpected write permission request');
      const isCodex = id === 'lioops-codex-logs';
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle(isCodex ? 'sessions' : 'projects', { create: true });
      const file = await folder.getFileHandle('shared-name.jsonl', { create: true });
      const writable = await file.createWritable();
      await writable.write(isCodex ? codex : claude);
      await writable.close();
      return folder;
    } });
  }, { codex: log('CODEX-LOCAL-PERSISTENCE-MARKER'), claude: claudeLog });

  await page.goto('/vi/?home');
  await page.getByRole('link', { name: 'Xem hoạt động AI', exact: true }).click();
  await expect(page).toHaveURL(/\/vi\/observe\/$/);
  const codex = page.getByRole('group', { name: 'Codex', exact: true });
  const claude = page.getByRole('group', { name: 'Claude', exact: true });
  const codexSession = page.locator('.ob-session').filter({ hasText: 'Observer shop' });
  const claudeSession = page.locator('.ob-session').filter({ hasText: 'Claude project' });

  await page.evaluate(async () => {
    // Seed the prior release's single-folder record.
    const picker = (window as unknown as { showDirectoryPicker(options: { id: string; mode: string }): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
    const handle = await picker({ id: 'lioops-codex-logs', mode: 'read' });
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('lioops-observer', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('settings');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('settings', 'readwrite');
        tx.objectStore('settings').put(handle, 'folder');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  });
  await page.goto('/vi/');
  await expect(page).toHaveURL(/\/vi\/observe\/$/);
  await expect(codexSession).toBeVisible();
  await expect(codex).toContainText('sessions · Đã nhớ trong trình duyệt');

  await codex.getByRole('button', { name: 'Đổi thư mục Codex' }).click();
  await expect(codexSession).toBeVisible();
  await claude.getByRole('button', { name: 'Chọn thư mục Claude' }).click();
  await expect(page.locator('.ob-session')).toHaveCount(2);
  await claudeSession.click();
  await expect(page.locator('.ob-messages')).toContainText('CLAUDE-LOCAL-PERSISTENCE-MARKER');

  await page.goto('/vi/');
  await expect(page).toHaveURL(/\/vi\/observe\/$/);
  await expect(page.locator('.ob-session')).toHaveCount(2);
  await page.evaluate(() => localStorage.setItem('permission-projects', 'prompt'));
  await expect(claudeSession).toHaveCount(0);
  await expect(codexSession).toBeVisible();
  await expect(page.locator('.ob-messages')).not.toContainText('CLAUDE-LOCAL-PERSISTENCE-MARKER');
  await page.reload();
  await expect(codexSession).toBeVisible();
  await expect(claude.getByRole('button', { name: 'Cho phép đọc lại thư mục' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('fixture-request'))).toBeNull();
  await claude.getByRole('button', { name: 'Cho phép đọc lại thư mục' }).click();
  await expect(page.locator('.ob-session')).toHaveCount(2);
  expect(await page.evaluate(() => localStorage.getItem('fixture-request'))).toBe('projects');

  await claude.getByRole('button', { name: 'Ngắt và quên thư mục' }).click();
  await expect(codexSession).toBeVisible();
  await expect(claudeSession).toHaveCount(0);
  await page.reload();
  await expect(codexSession).toBeVisible();
  await expect(claude.getByRole('button', { name: 'Chọn thư mục Claude' })).toBeVisible();
  await expect(claudeSession).toHaveCount(0);

  await codex.getByRole('button', { name: 'Ngắt và quên thư mục' }).click();
  await expect(codex.getByRole('button', { name: 'Chọn thư mục Codex' })).toBeVisible();
  await expect(page.locator('.ob-session')).toHaveCount(0);
  await page.goto('/vi/');
  await expect(page.getByRole('link', { name: 'Xem hoạt động AI', exact: true })).toBeVisible();
  expect(outbound).toEqual([]);
  expect(errors).toEqual([]);
});

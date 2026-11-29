import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { DEFAULT_SETTINGS } from '../extension/core/settings.js';

test('one chat key and local speech can start from the desktop settings panel', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.LIVE_COMPANION_BROWSER || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== 'https://desktop.test' || !/^\/(desktop\/ui|extension)\/[\w./-]+\.(html|js|css|png)$/.test(pathname)) return route.abort();
    const url = new URL('..' + pathname, import.meta.url);
    const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png' };
    return route.fulfill({ contentType: type[pathname.split('.').pop()], body: await readFile(url) });
  });
  await page.addInitScript(settings => {
    const ai = { mode: 'chatgpt-local', chatgpt: { connected: false }, speech: { cached: true, status: 'ready' } };
    window.requests = [];
    window.desktopAPI = {
      onState() {}, onCapture() {}, captureEvent() {},
      async command(type, payload = {}) {
        window.requests.push({ type, payload });
        if (type === 'get-state') return { ok: true, settings, state: { status: 'idle', events: [], logs: [] } };
        if (type === 'ai-set-mode') ai.mode = payload.mode;
        return { ok: true, ai };
      },
    };
  }, DEFAULT_SETTINGS);
  await page.goto('https://desktop.test/desktop/ui/index.html');
  await page.waitForFunction(() => document.body.dataset.ready === 'true' && document.body.dataset.aiReady === 'true');
  await page.locator('input[name="interface-mode"][value="pro"]').check();
  await page.locator('#open-settings').click();
  await page.locator('input[name="ai-mode"][value="api"]').check();
  await page.locator('#api-speech-mode').selectOption('api-local');
  await page.waitForFunction(() => document.body.dataset.aiMode === 'api-local');
  assert.equal(await page.locator('#local-speech-status').isVisible(), true);
  assert.equal(await page.locator('#transcription-api-key').isDisabled(), true);
  assert.equal(await page.locator('#transcription-api-key').isVisible(), false);
  assert.equal(await page.locator('#chat-api-key').isEnabled(), true);
  await page.locator('#chat-api-key').fill('test-only-chat-key');
  await page.locator('#save-settings').click();
  await page.waitForFunction(() => document.querySelector('#feedback').textContent.includes('已保存'));
  await page.locator('#return-to-chat').click();
  await page.locator('#start-button').click();
  assert.equal(await page.evaluate(() => window.requests.some(item => item.type === 'start')), true);
  const saved = await page.evaluate(() => window.requests.find(item => item.type === 'save-settings').payload.settings);
  assert.equal(saved.chat.apiKey, 'test-only-chat-key');
  assert.equal(saved.transcription.apiKey, '');
});

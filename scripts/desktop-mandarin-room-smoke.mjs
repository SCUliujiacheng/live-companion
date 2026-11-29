// Drive the desktop UI, its native tab capture, and CPU Whisper on the Windows runner.
// The chat service is deterministic and the Bilibili room is an isolated local fixture.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { selectCommittedAIMode } from './desktop-smoke-helpers.mjs';

const root = resolve(import.meta.dirname, '..');
const cache = process.argv[2];
assert.ok(cache, 'Pass the Whisper cache prepared by the speech acceptance test');
const profile = await mkdtemp(join(tmpdir(), 'live-companion-mandarin-'));
const incoming = '这个模型能用来读弹幕吗';
const reply = '拿它读弹幕会是什么声音呀';
const requests = [];
let matched = false;
const server = createServer(async (req, res) => {
  try {
    requests.push(req.url);
    assert.equal(req.url, '/v1/chat/completions', 'only the text service may receive a request');
    assert.equal(req.headers.authorization, 'Bearer fixture-chat-only');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const { events, currentSources } = JSON.parse(messages.find(message => message.role === 'user').content);
    const speech = events.filter(event => event.kind === 'speech').map(event => event.text).join('');
    matched = /功能|模型|强大|強大/.test(speech) &&
      events.some(event => event.kind === 'chat' && event.user === '观众甲' && event.text === incoming);
    const source = events.find(event => event.kind === 'chat' && event.text === incoming && currentSources.includes(event.ref))
      ?? events.find(event => event.kind === 'speech' && currentSources.includes(event.ref) && /功能|模型|强大|強大/.test(event.text));
    matched = matched && Boolean(source);
    console.log(JSON.stringify({ recognized: speech, combined: matched }));
    const candidate = { action: matched ? 'reply' : 'wait', text: matched ? reply : '', source: source?.ref, point: '模型读弹幕的声音', reason: '合成测试', confidence: 0.95, scene: 'chat', respondsToSelf: false };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(candidate) } }] }));
  } catch (error) {
    console.error(error.message);
    res.writeHead(400).end('{}');
  }
});
let app, page;
try {
  await cp(resolve(cache), join(profile, 'speech'), { recursive: true });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const env = { ...process.env, LIVE_COMPANION_TEST_USER_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({args: [join(root, 'tests/fixtures/desktop-integration/main.cjs')], env, timeout: 40000});
  page = await app.firstWindow();
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  await page.locator('#room-url').fill('12345');
  await page.locator('#open-room-button').click();
  await page.waitForFunction(() => document.querySelector('#room-detail').textContent.includes('12345'));
  assert.equal(await page.locator('body').getAttribute('data-interface-mode'),'basic');
  await page.locator('#basic-action').click();
  await page.locator('#settings-view').waitFor({state:'visible'});
  await page.waitForFunction(() => document.body.dataset.aiReady === 'true');
  await selectCommittedAIMode(page, 'api');
  await page.locator('#api-speech-mode').selectOption('api-local');
  await page.waitForFunction(() => document.body.dataset.aiMode === 'api-local' && !document.querySelector('#ai-mode-picker').disabled);
  await page.locator('#chat-base-url').fill('http://127.0.0.1:' + server.address().port + '/v1');
  await page.locator('#chat-api-key').fill('fixture-chat-only');
  await page.locator('#chat-model').fill('test-chat');
  assert.equal(await page.locator('#nickname').inputValue(), '', 'acceptance starts with no manually configured nickname');
  await page.locator('#save-settings').click();
  await page.waitForFunction(() => document.querySelector('#feedback').textContent.includes('设置已保存'));
  await page.locator('#close-settings').click();
  assert.equal(await page.locator('#mode-picker').isVisible(),false);
  await page.locator('#basic-action').click();
  await page.waitForFunction(() => document.querySelector('#status-label').textContent === '陪聊中');
  // Play licensed speech in the room renderer, never inject a transcript or audio IPC event.
  await app.evaluate(async ({ webContents }, danmaku) => {
    const room = webContents.getAllWebContents().find(tab => tab.getURL() === 'https://live.bilibili.com/12345');
    await room.executeJavaScript(`(async () => {
      addChat('观众甲', ${JSON.stringify(danmaku)});
      const context = new AudioContext();
      window.replayContext = context;
      await context.resume();
      const response = await fetch('/fixture/chinese-speech.wav');
      const clip = await context.decodeAudioData(await response.arrayBuffer());
      const padded = context.createBuffer(1, clip.length + context.sampleRate * 2, context.sampleRate);
      padded.copyToChannel(clip.getChannelData(0), 0);
      const source = context.createBufferSource();
      source.buffer = padded;
      source.connect(context.destination);
      source.start();
    })()`, true);
  }, incoming);
  await page.waitForFunction(() => document.querySelector('#sent-count').textContent.includes('1 条'), undefined, { timeout: 60000 });
  await page.locator('#basic-action').click();
  await page.waitForFunction(() => document.querySelector('#status-label').textContent === '未开始');
  const sent = await app.evaluate(({ webContents }) => webContents.getAllWebContents()
    .find(tab => tab.getURL() === 'https://live.bilibili.com/12345').executeJavaScript('window.sent'));
  assert.deepEqual(sent, [reply]);
  assert.ok(matched);
  assert.ok(requests.length > 0 && requests.every(path => path === '/v1/chat/completions'));
  console.log('Passed: ordinary mode setup, one-click automatic start and stop, Mandarin and danmaku in one request, and exactly one fixture delivery.');
} catch (error) {
  if (page) console.error(await page.locator('body').innerText({timeout: 3000}).catch(() => 'renderer unavailable'));
  throw error;
} finally {
  try { await app?.close(); } finally {
    if (server.listening) await new Promise(done => server.close(done));
    await rm(profile, {recursive: true, force: true, maxRetries: 10, retryDelay: 300});
  }
}

// Optional live layout diagnostic. Uses a new signed-out profile. Never starts
// a companion session, reads chat messages, records audio, or submits a form
// on the remote page. Run desktop:build before invoking this script.
import { _electron } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const requested = process.argv[2];
if (!/^[1-9][0-9]*$/.test(requested || '')) throw new Error('Pass the public Bilibili room number');
const root = resolve(import.meta.dirname, '..');
const profile = await mkdtemp(join(tmpdir(), 'live-companion-layout-'));
const env = { ...process.env, LIVE_COMPANION_TEST_USER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await _electron.launch({ args: [root], env, timeout: 30000 });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setOpacity(0);
    window.setSkipTaskbar(true);
    window.showInactive();
  });
  await page.locator('#room-url').fill(requested);
  await page.locator('#open-room-button').click();
  const standard = page.locator('#standard-room-button');
  await standard.waitFor({ state: 'visible', timeout: 80000 });
  console.log(JSON.stringify({ offered: await standard.textContent() }));
  await standard.click({ timeout: 60000 });
  let previous = null;
  let last;
  let attemptedPlayback = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(3000);
    last = await app.evaluate(async ({ webContents }, allowPlay) => {
      const room = webContents.getAllWebContents().find(wc =>
        /^https:\/\/live\.bilibili\.com\/blanc\/[1-9]\d*\/?(?:[?#]|$)/.test(wc.getURL()));
      if (!room) return {};
      const inspect = allow => {
        const video = document.querySelector('video');
        const gate = /安全验证|请完成验证|请先登录后观看|登录后观看直播/.test(document.body?.innerText || '');
        const button = allow && !gate && !video?.currentTime &&
          [...document.querySelectorAll('button,[role="button"]')].find(el =>
            el.getClientRects().length && !el.disabled && ['播放', '开始播放', '播放直播'].includes(
              (el.getAttribute('aria-label') || el.title || el.innerText || '').trim()));
        if (button) button.click();
        return { path: location.pathname, composer: !!document.querySelector('#chat-control-panel-vm textarea,.chat-input-ctnr textarea'),
          player: !!document.querySelector('video,bwp-video,#live-player,.live-player-ctnr'), gated: gate,
          clickedPlay: !!button, time: video?.currentTime ?? null, paused: video?.paused ?? null };
      };
      return Promise.race([room.executeJavaScript('(' + inspect.toString() + ')(' + JSON.stringify(allowPlay) + ')', true),
        new Promise(resolve => setTimeout(() => resolve({}), 1000))]).catch(() => ({}));
    }, !attemptedPlayback);
    attemptedPlayback ||= !!last.clickedPlay;
    if (last.gated || (previous !== null && last.time > previous + .2)) break;
    if (typeof last.time === 'number') previous ??= last.time;
  }
  console.log(JSON.stringify({ requested, ...last, attemptedPlayback,
    advanced: previous !== null && last?.time > previous + .2 }));
  if (!last?.composer) throw new Error('No standard-room composer was confirmed in the top document');
} finally {
  await app?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}

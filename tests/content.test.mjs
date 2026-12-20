import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch { /* Optional local browser integration. */ }

test('DOM adapter reads only new chat and refuses occupied, duplicate, off-room, and uncertain sends', { skip: !playwright }, async () => {
  const browser = await playwright.chromium.launch({ headless: true, ...(process.env.LIVE_COMPANION_BROWSER ? { executablePath: process.env.LIVE_COMPANION_BROWSER } : {}) });
  try {
    const page = await browser.newPage();
    const fixture = await readFile(new URL('./fixtures/room.html', import.meta.url), 'utf8');
    await page.route('https://live.bilibili.com/**', route => route.fulfill({ contentType: 'text/html', body: fixture }));
    await page.goto('https://live.bilibili.com/12345');
    await page.evaluate(() => {
      window.emitted = [];
      window.chrome = { runtime: { id: 'test-extension', onMessage: { addListener(listener) { window.receive = listener; } }, sendMessage(message) { window.emitted.push(message); return Promise.resolve(); } } };
      window.command = message => new Promise(resolve => {
        const asynchronous = window.receive({ target: 'content', expiresAt:Date.now()+10_000, ...message }, { id: 'test-extension' }, resolve);
        if (asynchronous !== true) resolve({ ok: false, error: 'Unhandled command' });
      });
    });
    await page.addScriptTag({ content: await readFile(new URL('../extension/content.js', import.meta.url), 'utf8') });
    const command = message => page.evaluate(message => window.command(message), message);
    await page.evaluate(() => {
      const item = document.querySelector('.danmaku-item');
      delete item.dataset.id;
      item.dataset.id_str = '567890';
    });
    assert.equal((await command({ type: 'attach', sessionId: 'one', nickname: '自己' })).roomId, '12345');
    await page.evaluate(() => {
      const item = document.querySelector('.danmaku-item');
      item.replaceWith(item.cloneNode(true));
    });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.emitted.length), 0);
    await page.evaluate(() => { window.addChat('观众A', '聊到哪里啦', 'new-one'); window.addChat('观众A', '聊到哪里啦', 'new-one'); });
    await page.waitForTimeout(100);
    const events = await page.evaluate(() => window.emitted.flatMap(message => message.events ?? []));
    assert.equal(events.length, 1);
    assert.equal(events[0].text, '聊到哪里啦');
    assert.equal(events[0].user, '观众A');

    const draft = page.locator('textarea');
    await draft.fill('  ');
    await draft.evaluate(element => element.blur());
    assert.equal((await command({ type: 'send', sessionId: 'one', messageId: 'whitespace', text: '不要覆盖' })).ok, false);
    assert.equal(await draft.inputValue(), '  ', 'whitespace typed by the viewer is a draft too');

    await page.locator('textarea').fill('用户还没写完');
    assert.equal((await command({ type: 'send', sessionId: 'one', messageId: 'busy', text: '不能覆盖' })).ok, false);
    assert.equal(await page.locator('textarea').inputValue(), '用户还没写完');
    assert.equal(await page.evaluate(() => window.clickCount), 0);
    await page.locator('textarea').fill('');
    await page.locator('textarea').evaluate(element => element.blur());
    const stale = await command({ type:'send', sessionId:'one', messageId:'expired', text:'过期', expiresAt:Date.now()-1 });
    assert.equal(stale.ok,false);
    assert.equal(await page.evaluate(()=>window.clickCount),0);
    const stalled = await page.evaluate(async()=>{
      const expiresAt=Date.now()+10_000;
      const now=Date.now;
      try {
        const sent=window.command({type:'send',sessionId:'one',messageId:'suspend',text:'挂起后不发送',expiresAt});
        Date.now=()=>expiresAt+1;
        return await sent;
      } finally {Date.now=now;}
    });
    assert.equal(stalled.ok,false);
    assert.equal(await page.evaluate(()=>window.clickCount),0);
    assert.equal(await draft.inputValue(),'');
    const cancelled = command({ type: 'send', sessionId: 'one', messageId: 'cancel-before-click', text: '这条应被取消' });
    await page.waitForTimeout(20);
    const cancelResult = await command({ type: 'cancel-send', sessionId: 'one' });
    const cancelOutcome = await cancelled;
    assert.equal(cancelResult.ok, true);
    assert.equal(cancelOutcome.ok, false);
    assert.equal(await page.evaluate(() => window.clickCount), 0);
    assert.equal(await page.locator('textarea').inputValue(), '');
    const editedThenCancelled = command({ type: 'send', sessionId: 'one', messageId: 'cancel-after-user-edit', text: '助手的草稿' });
    await page.waitForTimeout(20);
    await page.evaluate(() => { document.querySelector('textarea').value = '用户的新输入'; return window.command({ type: 'cancel-send', sessionId: 'one' }); });
    assert.equal((await editedThenCancelled).ok, false);
    assert.equal(await page.locator('textarea').inputValue(), '用户的新输入');
    assert.equal(await page.evaluate(() => window.clickCount), 0);
    await page.locator('textarea').fill('');
    await page.locator('textarea').evaluate(element => element.blur());
    await draft.evaluate(element => element.addEventListener('input', () => { element.readOnly = true; }, { once: true }));
    assert.equal((await command({ type: 'send', sessionId: 'one', messageId: 'just-muted', text: '不应发出' })).ok, false);
    assert.equal(await page.evaluate(() => window.clickCount), 0, 'a composer locked during editing must not submit');
    assert.equal(await draft.inputValue(), '');

    await draft.evaluate(element => {
      element.readOnly = false;
      const button = document.querySelector('.send-button');
      button.disabled = true;
      element.addEventListener('input', () => { button.disabled = !element.value.trim(); });
    });
    assert.equal((await command({ type: 'send', sessionId: 'one', messageId: 'send-one', text: '接个话' })).ok, true);
    assert.equal((await command({ type: 'send', sessionId: 'one', messageId: 'send-one', text: '接个话' })).ok, false);
    assert.equal(await page.evaluate(() => window.clickCount), 1);

    await page.evaluate(() => {
      window.suppressEcho = true;
      document.querySelector('.send-button').addEventListener('click', () => {
        const input = document.querySelector('textarea');
        const text = input.value;
        input.value = '';
        window.addChat('别的观众', text);
      }, { once: true });
    });
    const uncertain = await command({ type: 'send', sessionId: 'one', messageId: 'no-echo', text: '没有回声的测试' });
    assert.equal(uncertain.ok, false);
    assert.equal(uncertain.uncertain, true, 'a different viewer posting identical text cannot confirm our send');
    const otherEcho = await page.evaluate(() => window.emitted.flatMap(message => message.events ?? []).find(event => event.user === '别的观众'));
    assert.equal(otherEcho?.kind, 'chat');
    assert.equal(await page.evaluate(() => window.clickCount), 2);
    await page.evaluate(() => history.pushState({}, '', '/54321'));
    assert.equal((await command({ type: 'send', sessionId: 'one', messageId: 'wrong-room', text: '不应发出' })).ok, false);
    assert.equal(await page.evaluate(() => window.clickCount), 2);
    await command({ type: 'detach', sessionId: 'one' });

    // The standard room can put its send control beside the input's wrapper.
    // Also exercise the public account link when no nickname was configured.
    await page.evaluate(() => {
      history.pushState({}, '', '/blanc/34');
      const panel = document.querySelector('#chat-control-panel-vm');
      document.querySelector('.send-button').remove();
      const sendButton = document.createElement('div');
      sendButton.className = 'send-btn';
      sendButton.textContent = '发送';
      panel.append(sendButton);
      sendButton.onclick = () => {
        window.clickCount++;
        const input = panel.querySelector('textarea');
        const text = input.value;
        window.addChat('另一位观众', text).dataset.uid = '123';
        setTimeout(() => {
          window.addChat('自己的公开昵称', text).dataset.uid = '456';
          // Some renderers process the cleared draft after the chat list updates.
          setTimeout(() => { input.value = ''; }, 50);
        }, 2800);
      };
      const streamerLink = document.createElement('a');
      streamerLink.href = 'https://space.bilibili.com/123';
      streamerLink.textContent = '主播的个人空间';
      document.body.append(streamerLink);
    });
    assert.equal((await command({ type: 'attach', sessionId: 'two' })).roomId, '34');
    const unknownSender = await command({ type: 'send', sessionId: 'two', messageId: 'need-nickname', text: '接住这一句' });
    assert.equal(unknownSender.ok, false);
    assert.match(unknownSender.error, /昵称/);
    assert.equal(await page.evaluate(() => window.clickCount), 2);
    await page.evaluate(() => {
      const navbar = document.createElement('header');
      navbar.className = 'link-navbar';
      navbar.innerHTML = '<div class="user-panel-ctnr"><a href="https://space.bilibili.com/456">我的空间</a></div>';
      document.body.prepend(navbar);
    });
    const uidConfirmed = await command({ type: 'send', sessionId: 'two', messageId: 'uid-confirmed', text: '接住这一句' });
    assert.equal(uidConfirmed.ok, true, uidConfirmed.error);
    await page.waitForTimeout(120);
    const sameText = await page.evaluate(() => window.emitted.flatMap(message => message.events ?? []).filter(event => event.text === '接住这一句'));
    assert.deepEqual(sameText.map(event => [event.user, event.kind]), [['另一位观众', 'chat'], ['自己的公开昵称', 'self']]);
    assert.equal(await page.evaluate(() => window.clickCount), 3);
    await command({ type: 'detach', sessionId: 'two' });

    // Observed /blanc/34 markup: the account link opens its settings, and the
    // send target is an unlabeled div wrapping an icon beside .chat-input-area.
    await page.evaluate(() => {
      document.querySelector('.user-panel-ctnr a').href = 'https://link.bilibili.com/p/center/index#/user-center/my-info/operation';
      const ctnr = document.querySelector('.chat-input-ctnr');
      const area = document.createElement('div');
      area.className = 'chat-input-area';
      area.append(ctnr.querySelector('textarea'));
      const button = document.querySelector('.send-btn');
      button.className = 'send-btn-wrapper';
      button.style.display = 'none';
      button.innerHTML = '<span class="send-btn-icon"></span>';
      ctnr.replaceChildren(area, button);
      let renderTimer;
      const input = area.querySelector('textarea');
      const render = () => {
        clearTimeout(renderTimer);
        button.style.display = 'none';
        if (input.value && document.activeElement === input) {
          renderTimer = setTimeout(() => { button.style.display = 'flex'; }, 220);
        }
      };
      for (const event of ['focus', 'input', 'blur']) input.addEventListener(event, render);
      button.onclick = () => {
        window.clickCount++;
        const input = area.querySelector('textarea');
        const text = input.value;
        window.ownEchoArrived = false;
        window.addChat('自己的公开昵称', text).dataset.uid = '777';
        input.value = '';
        setTimeout(() => {
          window.ownEchoArrived = true;
          window.addChat('自己的公开昵称', text).dataset.uid = '0';
        }, 150);
      };
    });
    await command({ type: 'attach', sessionId: 'invalid-uid', viewerUid: '456oops' });
    const invalidUid = await command({ type: 'send', sessionId: 'invalid-uid', messageId: 'reject-uid', text: '不会发出' });
    assert.match(invalidUid.error, /昵称/);
    assert.equal(await page.evaluate(() => window.clickCount), 3);
    await command({ type: 'attach', sessionId: 'desktop', viewerUid: '456', nickname: '自己的公开昵称' });
    await draft.focus();
    const occupied = await command({ type: 'send', sessionId: 'desktop', messageId: 'active-composer', text: '留给用户输入' });
    assert.equal(occupied.ok, false);
    assert.equal(await draft.inputValue(), '');
    await draft.evaluate(input => input.blur());
    const interrupted = command({ type: 'send', sessionId: 'desktop', messageId: 'viewer-takes-over', text: '这条正在准备' });
    await page.waitForFunction(() => document.activeElement?.value === '这条正在准备');
    await page.keyboard.type('hi');
    assert.equal((await interrupted).ok, false);
    assert.equal(await draft.inputValue(), 'hi', 'viewer keeps their text when taking focus back during a pending send');
    assert.equal(await page.evaluate(() => window.clickCount), 3);
    await draft.fill('');
    await draft.evaluate(input => input.blur());
    await draft.evaluate(input=>input.addEventListener('input',()=>{
      document.querySelector('.user-panel-ctnr a').href='https://space.bilibili.com/987';
    },{once:true}));
    const switched=await command({type:'send',sessionId:'desktop',messageId:'switched',text:'已换号'});
    assert.equal(switched.ok,false);
    assert.match(switched.error,/账号/);
    assert.equal(await page.evaluate(()=>window.clickCount),3);
    assert.equal(await draft.inputValue(),'');
    await page.evaluate(()=>{document.querySelector('.user-panel-ctnr a').href='https://space.bilibili.com/456';});
    const iconResult = await command({ type: 'send', sessionId: 'desktop', messageId: 'icon-send', text: '这回合节奏真紧' });
    assert.equal(iconResult.ok, true, iconResult.error);
    assert.equal(await page.evaluate(() => window.ownEchoArrived), true, 'a conflicting nonzero UID cannot confirm a send, even with the same nickname and text');
    assert.equal(await page.evaluate(() => window.clickCount), 4);
    assert.equal(await draft.evaluate(input => document.activeElement === input), false, 'release the automatically focused input after sending');
    await command({ type: 'detach', sessionId: 'desktop' });
  } finally { await browser.close(); }
});

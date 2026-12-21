import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function preload({ url = 'https://live.bilibili.com/12345', mainFrame = true, invoke, now = Date.now } = {}) {
  const sent = [];
  const handlers = new Map();
  const location = new URL(url);
  const window = {};
  window.top = window;
  const sandbox = {
    URL, Promise, Set, Map, Object, Date: {now}, setTimeout, clearTimeout,
    process: { isMainFrame: mainFrame }, location, window,
    document: { title: '测试直播间' },
    addEventListener() {},
    require(name) {
      assert.equal(name, 'electron');
      return { ipcRenderer: { invoke, on(channel, handler) { handlers.set(channel, handler); }, send(channel, message) { sent.push({ channel, message: structuredClone(message) }); } } };
    },
  };
  const context = vm.createContext(sandbox);
  const source = await readFile(new URL('../desktop/room-preload.cjs', import.meta.url), 'utf8');
  vm.runInContext(source + `\nchrome.runtime.onMessage.addListener((message, sender, respond) => {
    globalThis.observedCommand = {message, sender};
    if (message.type === 'send') { Promise.resolve().then(() => respond({ok:true})); return true; }
    respond({ok:true, roomId:'12345', title:'测试直播间'}); return false;
  });`, context);
  return { sent, handlers, context, command(request) { handlers.get('room-command')?.({}, request); } };
}

test('desktop pre-click permission fails closed on missing, thrown, rejected, malformed, stalled and late IPC', async () => {
  const permit=async(invoke,now)=>{
    const fixture=await preload({invoke,now});
    return vm.runInContext("desktopRoomCanClick({sessionId:'one',messageId:'two',text:'not-part-of-guard'})",fixture.context);
  };
  assert.equal(await permit(async(channel,body)=>{
    assert.equal(channel,'room-allow-click');
    assert.deepEqual(structuredClone(body),{sessionId:'one',messageId:'two'});return true;
  }),true);
  for(const invoke of [undefined,()=>{throw Error('closed');},async()=>{throw Error('rejected');},
      async()=>false,async()=>({ok:true}),()=>new Promise(()=>{})]){
    assert.equal(await permit(invoke),false);
  }
  let time=100;
  assert.equal(await permit(async()=>{time+=351;return true;},()=>time),false);
});

test('desktop preload bridges allowed commands and async responses without exposing a page API', async () => {
  const fixture = await preload();
  fixture.command({ requestId: 'request-one', type: 'send', payload: { sessionId: 'session-one', messageId: 'message-one', expiresAt: 1800000000000, text: '自然接话', target: 'dangerous', apiKey: 'not-forwarded' } });
  await Promise.resolve();
  const observed = structuredClone(fixture.context.observedCommand);
  assert.deepEqual(observed, { message: { target: 'content', type: 'send', sessionId: 'session-one', messageId: 'message-one', expiresAt: 1800000000000, text: '自然接话' }, sender: { id: 'desktop-room' } });
  assert.deepEqual(fixture.sent, [{ channel: 'room-result', message: { requestId: 'request-one', result: { ok: true } } }]);
  assert.equal(vm.runInContext('globalThis.chrome', fixture.context), undefined);
  assert.equal(vm.runInContext('window.electronAPI', fixture.context), undefined);
});

test('desktop preload declines arbitrary commands and non-room or iframe callers', async () => {
  const fixture = await preload();
  fixture.command({ requestId: 'arbitrary', type: 'executeJavaScript', payload: { code: 'dangerous' } });
  assert.equal(fixture.sent[0].message.result.ok, false);
  assert.equal(fixture.context.observedCommand, undefined);
  for (const options of [{ url: 'https://example.com/12345' }, { url: 'https://live.bilibili.com/' }, { mainFrame: false }]) {
    const denied = await preload(options);
    denied.command({ requestId: 'denied', type: 'send', payload: { sessionId: 'one', messageId: 'one', text: '不应发送' } });
    assert.equal(denied.context.observedCommand, undefined);
    assert.ok(denied.sent.every(item => item.message.result?.ok !== true));
  }
});

test('only an attach command can carry a validated viewer UID to the isolated adapter', async () => {
  const fixture = await preload();
  fixture.command({ requestId: 'one', type: 'attach', payload: { sessionId: 'test', viewerUid: '456' } });
  assert.equal(fixture.context.observedCommand.message.viewerUid, '456');
  fixture.command({ requestId: 'two', type: 'attach', payload: { sessionId: 'test', viewerUid: '456bad' } });
  assert.equal(fixture.context.observedCommand.message.viewerUid, undefined);
  fixture.command({ requestId: 'three', type: 'cancel-send', payload: { sessionId: 'test', viewerUid: '456' } });
  assert.equal(fixture.context.observedCommand.message.viewerUid, undefined);
});

test('desktop preload forwards only room event types and provides read-only status', async () => {
  const fixture = await preload();
  fixture.command({ requestId: 'status-one', type: 'status' });
  assert.equal(fixture.context.observedCommand, undefined);
  assert.deepEqual(fixture.sent[0].message.result, { ok: true, roomId: '12345', title: '测试直播间', adapterReady: true });
  vm.runInContext(`chrome.runtime.sendMessage({target:'background',type:'room-gone',sessionId:'one'}); chrome.runtime.sendMessage({target:'background',type:'get-settings'});`, fixture.context);
  assert.equal(fixture.sent.filter(item => item.channel === 'room-event').length, 1);
  assert.equal(fixture.sent.at(-1).message.type, 'room-gone');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav, VoiceSegmenter } from '../extension/audio/wav.js';
import { startCapture } from '../extension/audio/capture.js';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

function feed(segmenter, level, ms, start = 1_000) {
  const output = [];
  for (let elapsed = 0; elapsed < ms; elapsed += 20) {
    output.push(...segmenter.push(new Float32Array(320).fill(level), start + elapsed).segments);
  }
  return output;
}

test('WAV stores signed mono PCM with a valid header and clips extreme samples', async () => {
  const blob = encodeWav(new Float32Array([-2, -1, 0, 1, 2]), 16_000);
  const view = new DataView(await blob.arrayBuffer());
  assert.equal(blob.type, 'audio/wav');
  assert.equal(view.byteLength, 54);
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(40, true), 10);
  assert.deepEqual(Array.from({ length: 5 }, (_, i) => view.getInt16(44 + i * 2, true)), [-32768, -32768, 0, 32767, 32767]);
});

test('silence and brief noise do not become transcription requests', () => {
  const segmenter = new VoiceSegmenter(16_000);
  assert.equal(feed(segmenter, 0, 10_000).length, 0);
  assert.equal(feed(segmenter, 0.1, 300).length, 0);
  assert.equal(feed(segmenter, 0, 1_000).length, 0);
  assert.equal(segmenter.speaking, false);
});

test('speech emits only after sustained silence and preserves its start time', () => {
  const segmenter = new VoiceSegmenter(16_000);
  feed(segmenter, 0, 200, 1_000);
  assert.equal(feed(segmenter, 0.2, 800, 1_200).length, 0);
  assert.equal(segmenter.speaking, true);
  assert.equal(feed(segmenter, 0, 880, 2_000).length, 0);
  const segments = feed(segmenter, 0, 20, 2_880);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].at, 1_000);
  assert.equal(segments[0].durationMs, 1_900);
  assert.equal(segments[0].pcm.length, 30_400);
  assert.equal(segmenter.speaking, false);
});

test('continuous audio is split and memory stays bounded', () => {
  const segmenter = new VoiceSegmenter(16_000);
  const segments = feed(segmenter, 0.2, 60_000);
  assert.equal(segments.length, 7);
  assert.ok(segments.every(segment => segment.durationMs <= 8_000));
  assert.ok(segmenter.bufferedSamples <= 128_000);
});

test('reset discards pending audio so stopping cannot flush an old utterance', () => {
  const segmenter = new VoiceSegmenter(16_000);
  feed(segmenter, 0.2, 800);
  segmenter.reset();
  assert.equal(feed(segmenter, 0, 1_000).length, 0);
  assert.equal(segmenter.speaking, false);
});

test('speech ending at a maximum-length boundary still transitions to silence', () => {
  const segmenter = new VoiceSegmenter(16_000);
  assert.equal(feed(segmenter, 0.2, 8_000).length, 1);
  assert.equal(segmenter.speaking, true);
  feed(segmenter, 0, 1_000);
  assert.equal(segmenter.speaking, false);
});

test('the worklet mixes channels and caps its unacknowledged message backlog', async () => {
  let Processor;
  const messages = [];
  const sandbox = {
    Float32Array, currentTime: 0, sampleRate: 16_000,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage(message) { messages.push(message); } }; } },
    registerProcessor(_name, implementation) { Processor = implementation; },
  };
  vm.runInNewContext(await readFile(new URL('../extension/audio/pcm-worklet.js', import.meta.url), 'utf8'), sandbox);
  const processor = new Processor();
  const inputs = [[new Float32Array(128).fill(0.4), new Float32Array(128).fill(0.2)]];
  for (let index = 0; index < 160; index += 1) processor.process(inputs);
  assert.equal(messages.length, 4);
  assert.ok(Math.abs(messages[0].samples[0] - 0.3) < 0.000001);
  processor.port.onmessage({ data: { type: 'ack' } });
  for (let index = 0; index < 16; index += 1) processor.process(inputs);
  assert.equal(messages.length, 5);
  processor.port.onmessage({ data: { type: 'stop' } });
  assert.equal(processor.process(inputs), false);
});

function fakeAudio(t, { pendingResume = false } = {}) {
  const originals = new Map(['navigator', 'AudioContext', 'AudioWorkletNode'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  t.after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const track = new EventTarget();
  track.readyState = 'live';
  let stoppedTracks = 0;
  track.stop = () => { stoppedTracks += 1; track.readyState = 'ended'; };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const state = { connections: [], closeCount: 0, track, get stoppedTracks() { return stoppedTracks; } };
  let resumeEntered;
  state.resumeEntered = new Promise(resolve => { resumeEntered = resolve; });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia(constraints) { state.constraints = constraints; return stream; } } } });
  globalThis.AudioContext = class {
    constructor() { this.sampleRate = 16_000; this.currentTime = 0; this.state = 'suspended'; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
    createMediaStreamSource() { return { connect: target => state.connections.push(target), disconnect() {} }; }
    resume() { resumeEntered(); if (pendingResume) return new Promise(() => {}); this.state = 'running'; return Promise.resolve(); }
    close() { state.closeCount += 1; this.state = 'closed'; return Promise.resolve(); }
  };
  globalThis.AudioWorkletNode = class {
    constructor() { state.worklet = this; state.port = this.port = { postMessage() {}, close() {} }; }
    connect() {}
    disconnect() {}
  };
  return state;
}

test('stopping capture releases resources, keeps original tab playback connected, and prevents new callbacks', async t => {
  const state = fakeAudio(t);
  let callbackCount = 0;
  const capture = await startCapture('authorized-tab', { onActivity() { callbackCount += 1; }, onLevel() { callbackCount += 1; } });
  assert.deepEqual(state.constraints, { audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: 'authorized-tab' } }, video: false });
  assert.equal(state.connections.length, 2);
  const handler = state.port.onmessage;
  handler({ data: { type: 'pcm', samples: new Float32Array(2048).fill(0.2), at: 0 } });
  assert.ok(callbackCount > 0);
  capture.stop();
  const countAtStop = callbackCount;
  handler({ data: { type: 'pcm', samples: new Float32Array(2048).fill(0.2), at: 0.128 } });
  assert.equal(callbackCount, countAtStop);
  assert.equal(state.stoppedTracks, 1);
  assert.equal(state.closeCount, 1);
  capture.stop();
  assert.equal(state.closeCount, 1);
});

test('a track ending while AudioContext.resume is pending cannot leak a capture startup', async t => {
  const state = fakeAudio(t, { pendingResume: true });
  let ended = 0;
  const startup = startCapture('authorized-tab', { onEnded() { ended += 1; } });
  await state.resumeEntered;
  state.track.dispatchEvent(new Event('ended'));
  await assert.rejects(startup, /音频已停止/);
  assert.equal(ended, 1);
  assert.equal(state.closeCount, 1);
  assert.equal(state.stoppedTracks, 1);
});

test('desktop capture can avoid a second audible playback connection', async t => {
  const state = fakeAudio(t);
  const capture = await startCapture('authorized-tab', {}, { monitorPlayback: false });
  assert.equal(state.connections.length, 1);
  capture.stop();
});

async function offscreenHarness(t) {
  let listener;
  const states=[];
  const url=path=>'chrome-extension://unit/'+path;
  globalThis.chrome={runtime:{id:'unit',getURL:url,onMessage:{addListener:fn=>{listener=fn;}},
    sendMessage:async message=>{states.push(structuredClone(message));return {ok:true};}}};
  await import('../extension/offscreen.js?test='+crypto.randomUUID());
  const invoke=(type,options={})=>new Promise(resolve=>listener({target:'offscreen',type,...options},
    {id:'unit',url:url('background.js')},resolve));
  t.after(async()=>{await invoke('stop');delete globalThis.chrome;});
  const start=()=>invoke('start',{sessionId:'a',settings:{sendLimit:5},mode:'auto',streamId:'mock-tab',room:{roomId:'22'}});
  return {invoke,start,states};
}

test('offscreen closes the track on deadline while paused and informs the worker once',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:100_000});
  const audio=fakeAudio(t);
  const {invoke,states}=await offscreenHarness(t);
  assert.equal((await invoke('start',{sessionId:'timer',settings:{sessionMinutes:1},streamId:'mock-tab',room:{roomId:'22'}})).ok,true);
  await invoke('pause');
  for(let i=0;i<65;i++){
    if(i<60)audio.port.onmessage({data:{type:'pcm',samples:new Float32Array(2048),at:i}});
    t.mock.timers.tick(1000);
  }
  assert.equal(audio.stoppedTracks,1);
  assert.equal(states.filter(m=>m.type==='deadline'&&m.sessionId==='timer').length,1);
  assert.equal((await invoke('resume')).ok,false);
});

test('offscreen signals loss of the actual audio track and rejects ordinary resume',async t=>{
  const audio=fakeAudio(t);
  const {invoke,start,states}=await offscreenHarness(t);
  assert.equal((await start()).ok,true);
  audio.track.dispatchEvent(new Event('ended'));
  const lost=states.at(-1).state;
  assert.equal(lost.status,'paused');assert.ok(lost.recoveryId);
  assert.equal((await invoke('resume',{sessionId:'a'})).ok,false);
  assert.equal((await invoke('pause',{sessionId:'old'})).ok,false);
  assert.equal(audio.stoppedTracks,1);
});

test('offscreen distinguishes a healthy silent stream from an audio worklet that stopped producing frames',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:100_000});
  const audio=fakeAudio(t);
  const {invoke,start,states}=await offscreenHarness(t);
  assert.equal((await start()).ok,true);
  for(let i=0;i<80;i++){
    audio.port.onmessage({data:{type:'pcm',samples:new Float32Array(2048),at:i}});
    t.mock.timers.tick(1000);
  }
  assert.equal(states.at(-1).state.status,'listening');
  assert.equal(audio.track.readyState,'live');
  t.mock.timers.tick(16_000);
  const lost=states.at(-1).state;
  assert.equal(lost.status,'paused');
  assert.ok(lost.recoveryId);
  assert.equal((await invoke('resume',{sessionId:'a'})).ok,false);
  assert.equal(audio.stoppedTracks,1);
  assert.equal(audio.closeCount,1);
  assert.equal(states.some(message=>message.type==='send'),false);
});

test('the first stale frame after sleep cannot revive capture before the delayed timer runs',async t=>{
  t.mock.timers.enable({apis:['Date','setInterval'],now:100_000});
  const audio=fakeAudio(t);
  let failures=0,levels=0;
  const capture=await startCapture('mock-tab',{onError(){failures++;},onLevel(){levels++;}});
  const handler=audio.port.onmessage;
  t.mock.timers.setTime(190_000);
  handler({data:{type:'pcm',samples:new Float32Array(2048),at:0}});
  t.mock.timers.tick(30_000);
  assert.equal(levels,0);
  assert.equal(failures,1);
  assert.equal(audio.stoppedTracks,1);
  assert.equal(audio.closeCount,1);
  capture.stop();
});

test('a processor failure without track loss pauses once and releases resources',async t=>{
  const audio=fakeAudio(t);
  const {start,states}=await offscreenHarness(t);
  assert.equal((await start()).ok,true);
  audio.worklet.onprocessorerror(new Event('processorerror'));
  audio.track.dispatchEvent(new Event('ended'));
  assert.equal(states.filter(message=>message.state?.status==='paused').length,1);
  assert.ok(states.at(-1).state.recoveryId);
  assert.equal(audio.worklet.onprocessorerror,null);
  assert.equal(audio.stoppedTracks,1);
});

test('offscreen closes a late stream grant after stop without reviving the session',async t=>{
  const audio=fakeAudio(t);
  const {invoke,start,states}=await offscreenHarness(t);
  const original=navigator.mediaDevices.getUserMedia;
  let release;
  navigator.mediaDevices.getUserMedia=()=>new Promise(resolve=>{release=()=>resolve(original());});
  const opening=start();await new Promise(resolve=>setImmediate(resolve));
  await invoke('stop');
  release();
  assert.equal((await opening).ok,false);
  assert.equal(audio.stoppedTracks,1);
  assert.equal(states.some(message=>message.state?.status==='listening'),false);
});

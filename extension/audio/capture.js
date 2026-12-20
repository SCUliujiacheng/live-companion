import { encodeWav, VoiceSegmenter } from './wav.js';

const FRAME_TIMEOUT_MS = 15_000;

export async function startCapture(streamId, callbacks = {}, options = { monitorPlayback: true }) {
  if (typeof streamId !== 'string' || !streamId) throw new Error('缺少直播标签页音频授权，请重新点击开始');
  let stream;
  let context;
  let source;
  let worklet;
  let segmenter;
  let stopped = false;
  let started = false;
  let frameTimer;
  let lastFrameAt;
  let speaking = false;
  let lastLevelAt = 0;
  let draining = false;
  let queuedBytes = 0;
  const queue = [];
  const trackListeners = [];
  let cancelStartup;
  const startupCancelled = new Promise((_, reject) => { cancelStartup = reject; });
  startupCancelled.catch(() => {});
  const notify = (name, ...values) => { if (!stopped) callbacks[name]?.(...values); };

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(frameTimer);
    cancelStartup(new Error('标签页音频已停止'));
    queue.length = 0;
    queuedBytes = 0;
    segmenter?.reset();
    for (const [track, listener] of trackListeners) track.removeEventListener('ended', listener);
    if (worklet) {
      worklet.onprocessorerror = null;
      worklet.port.onmessage = null;
      worklet.port.postMessage({ type: 'stop' });
      worklet.port.close();
      worklet.disconnect();
    }
    source?.disconnect();
    for (const track of stream?.getTracks() ?? []) track.stop();
    if (context) {
      context.onstatechange = null;
      if (context.state !== 'closed') void context.close().catch(() => {});
    }
  }

  function lost() {
    try { notify('onError', new Error('直播音频处理已中断，请检查播放并重新连接')); }
    finally { stop(); }
  }

  // An AudioWorklet can die or stop delivering samples while its source
  // MediaStreamTrack still says "live". Silence, in contrast, delivers zeros.
  function checkFrames(now) {
    if (stopped) return false;
    if (now - lastFrameAt < FRAME_TIMEOUT_MS && now >= lastFrameAt - 1000) return true;
    lost();
    return false;
  }

  async function drain() {
    if (draining || stopped) return;
    draining = true;
    try {
      while (queue.length && !stopped) {
        const item = queue.shift();
        queuedBytes -= item.blob.size;
        await callbacks.onSegment?.(item.blob, item.metadata);
      }
    } catch {
      notify('onError', new Error('音频片段处理失败，请暂停后重试'));
      stop();
    } finally { draining = false; }
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    });
    if (!stream.getAudioTracks().length) throw new Error('直播标签页没有可捕获的音轨');
    for (const track of stream.getAudioTracks()) {
      const ended = () => {
        if (stopped) return;
        try { notify('onEnded'); } finally { stop(); }
      };
      track.addEventListener('ended', ended);
      trackListeners.push([track, ended]);
    }
    context = new AudioContext();
    await Promise.race([context.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url)), startupCancelled]);
    if (stopped) throw new Error('标签页音频已停止');
    segmenter = new VoiceSegmenter(context.sampleRate);
    source = context.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(context, 'companion-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    // Chrome extension tab capture needs this playback restoration. Electron's
    // getMediaSourceId path appears to preserve local echo in Chromium, so its
    // caller can disable monitoring to avoid playing the same audio twice.
    if (options.monitorPlayback !== false) source.connect(context.destination);
    source.connect(worklet);
    worklet.connect(context.destination);
    worklet.onprocessorerror = lost;
    context.onstatechange = () => {
      if (started && context.state !== 'running') lost();
    };
    let previousChunkEnd = null;
    worklet.port.onmessage = ({ data }) => {
      if (stopped || data?.type !== 'pcm') return;
      worklet.port.postMessage({ type: 'ack' });
      if (!started || !(data.samples instanceof Float32Array)) return;
      // After sleep this message may run before the overdue timer. Do not
      // accept queued frames as proof that capture stayed healthy.
      const now = Date.now();
      if (!checkFrames(now)) return;
      const interrupted = now - lastFrameAt > 1000;
      lastFrameAt = now;
      try {
        // Discontinuities occur after suspended processing. Never glue old
        // speech to a later, unrelated conversation after a dropped backlog.
        if (interrupted || (previousChunkEnd !== null && Math.abs(data.at - previousChunkEnd) > 0.1)) {
          segmenter.reset();
          if (speaking) { speaking = false; notify('onActivity', { speaking: false, at: Date.now() }); }
        }
        previousChunkEnd = data.at + data.samples.length / context.sampleRate;
        // Map from the current audio clock, which can pause independently
        // of wall time. Preserve the age of frames delayed in the port.
        const frameAt = now - Math.max(0, context.currentTime - data.at) * 1_000;
        const result = segmenter.push(data.samples, frameAt);
        if (now - lastLevelAt >= 120) { lastLevelAt = now; notify('onLevel', Math.min(1, result.level * 5)); }
        if (result.speaking !== speaking) {
          speaking = result.speaking;
          notify('onActivity', { speaking, at: now });
        }
        for (const segment of result.segments) {
          const blob = encodeWav(segment.pcm, segment.sampleRate);
          if (queue.length >= 2 || queuedBytes + blob.size > 2 * 1024 * 1024) throw new Error('音频处理队列已满');
          queue.push({ blob, metadata: { at: segment.at, durationMs: segment.durationMs } });
          queuedBytes += blob.size;
        }
        void drain();
      } catch {
        notify('onError', new Error('音频处理跟不上直播，请暂停后重新开始'));
        stop();
      }
    };
    await Promise.race([context.resume(), startupCancelled]);
    if (stopped || stream.getAudioTracks().some(track => track.readyState === 'ended')) throw new Error('标签页音频已停止');
    started = true;
    lastFrameAt = Date.now();
    frameTimer = setInterval(() => checkFrames(Date.now()), 1000);
    return { stop };
  } catch (error) {
    stop();
    throw error;
  }
}

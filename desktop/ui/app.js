import { startCapture } from '../../extension/audio/capture.js';

const desktop = globalThis.desktopAPI;
const hasDesktop = Boolean(desktop?.command && desktop?.onState && desktop?.onCapture && desktop?.captureEvent);
const $ = id => document.getElementById(id);
const stateListeners = new Set();
const unsubscribers = [];
let toolbarBusy = false;
let roomInputDirty = false;
let roomStatus = { loggedIn: null, loading: false, url: '', title: '', error: '' };
let captureGeneration = 0;
let activeCapture = null;
let unloaded = false;
let aiState = { mode: 'chatgpt-local', chatgptModel: '', chatgpt: { connected: false, sharing: false, models: [], accounts: [] }, speech: { status: 'idle' } };
let aiLoaded = false;
let aiBusy = '';
let sessionActive = false;
let panelState;
let panelControls;
let power = {epoch: 0, locked: false, suspended: false, review: false};
const interfaceModeKey = 'live-companion.interface-mode';

function syncPower(state) {
  if (!state?.power || state.power.epoch < power.epoch) return;
  power = state.power;
  const banner = $('power-notice');
  const blocked = power.locked || power.suspended;
  banner.hidden = !power.review && !blocked;
  banner.querySelector('p').textContent = blocked
    ? '电脑已锁屏或休眠，暂停使用陪聊。解锁后请重新核对直播间和登录账号。'
    : power.review ? power.reason + '已结束本次陪聊。请核对直播间和登录账号，手动重新开始。首次只用「我来确认」。' : '';
  const manual = document.querySelector('input[name="mode"][value="review"]');
  document.querySelector('input[name="mode"][value="auto"]').disabled = power.review;
  if (power.review && !manual.checked) {
    manual.checked = true;
    manual.dispatchEvent(new Event('change', {bubbles:true}));
  }
}

function setInterfaceMode(mode, remember = true) {
  document.body.dataset.interfaceMode = mode;
  document.querySelector(`input[name="interface-mode"][value="${mode}"]`).checked = true;
  if (remember) {
    try { localStorage.setItem(interfaceModeKey, mode); } catch { /* The current window still works without storage. */ }
  }
  panelControls?.refresh();
  $('desktop-sidebar').scrollTop = 0;
}

// Derive the primary action from the same session and saved AI configuration used by the professional view.
function basicStep() {
  const panel = panelState;
  if (power.locked || power.suspended) return {label: '等待解锁', title: '陪聊未运行', hint: '解锁或唤醒后不会自动开始。'};
  if (!panel?.loaded || (!aiLoaded && aiBusy)) return { label: '正在准备…', hint: '正在读取连接设置。' };
  if (!aiLoaded) return { label: '重新读取 AI 连接', hint: '暂时无法读取 AI 设置，请重试。', action: 'retry' };
  if (panel.action === 'start') return { label: '正在开始…', title: '正在连接直播间', hint: '正在准备 AI 和直播声音。' };
  if (panel.action === 'stop') return { label: '正在结束…', hint: '正在停止监听。' };
  if (['starting', 'listening', 'paused'].includes(panel.status)) {
    const review = panel.status !== 'starting' && panel.mode === 'review';
    if (panel.waitingForVoice) return { title: '等待主播说话', hint: panel.waitingForVoice, label: '结束陪聊', action: 'stop', active: true };
    const title = panel.status === 'paused' ? '陪聊已暂停' : panel.status === 'starting' ? '正在连接直播间' : review ? '正在确认模式中陪聊' : '正在自动陪聊';
    const hint = panel.reconnectable ? '声音已断开。切换到专业模式可重新连接，恢复后逐句确认发送。'
      : panel.status === 'paused' ? panel.error || '结束后可以重新开始陪聊。'
      : review ? '切回专业模式可以查看和确认回复。'
      : panel.singing ? '当前已暂停接话，正在听歌。' : panel.room?.title || '正在听主播说话，留意新弹幕。';
    return { title, hint, label: '结束陪聊', action: 'stop', active: true };
  }
  if (toolbarBusy || roomStatus.loading) return { label: '正在打开直播间…', hint: '等待直播页面加载。' };
  if (roomInputDirty) return { label: '打开直播间', hint: '先打开刚输入的房间。按 Esc 可恢复当前地址。', action: 'open' };
  if (validStandardRoomId()) return { label: '打开标准直播页', hint: '切换到标准直播页后即可使用陪聊。', action: 'standard' };
  if (!panel.room?.roomId) return { label: '输入直播间号', hint: '在顶部输入房间号，或粘贴 B 站直播间链接。', action: 'room' };
  if (roomStatus.loggedIn === false) return { label: '刷新登录状态', hint: '请在左侧 B 站页面登录，完成后刷新。', action: 'reopen' };
  const usesAccount = aiState.mode === 'chatgpt-local';
  const cloudSpeech = aiState.mode === 'api';
  if (usesAccount ? !(aiState.chatgpt.connected && aiState.chatgpt.sharing) : !panel.hasChatKey || (cloudSpeech && !panel.hasSpeechKey)) {
    return { label: '连接 AI', hint: '登录 ChatGPT 或填写自己的 API，即可连接聊天服务。', action: 'settings' };
  }
  if (!cloudSpeech && ['loading', 'downloading'].includes(aiState.speech.status)) {
    return { label: '正在准备语音识别…', hint: '请稍候，可以在 AI 连接里查看进度。' };
  }
  if (!cloudSpeech && (!aiState.speech.cached || aiState.speech.status === 'error') && aiState.speech.status !== 'ready') {
    return { label: aiState.speech.cached ? '重新加载识音模型' : '下载识音模型', hint: aiState.speech.cached ? '本地识音加载失败，可以重试。' : '首次使用需下载约 80 MB，之后可直接开始陪聊。', action: 'prepare' };
  }
  if (power.review) return {label: '进入专业模式核对', title: '本次陪聊已结束', hint: '先核对房间和账号，再点击「开始陪聊」。每条回复由你确认后发送。', action: 'review'};
  return { label: '开始自动陪聊', hint: '根据主播的声音和新弹幕，用你的 B 站账号自动发言。', action: 'start' };
}

function renderBasic() {
  if (document.body.dataset.interfaceMode !== 'basic') return;
  const step = basicStep();
  for (const [id, text] of [['basic-title', step.title || 'AI 自动陪聊'], ['basic-status', step.hint], ['basic-action-label', step.label]]) {
    if ($(id).textContent !== text) $(id).textContent = text;
  }
  $('basic-view').dataset.active = String(Boolean(step.active));
  $('basic-action').disabled = !hasDesktop || !step.action || Boolean(panelState?.busy) || Boolean(aiBusy);
  $('basic-ai-settings').hidden = Boolean(step.active) || step.action === 'settings';
  const count = panelState?.sentCount || 0;
  $('basic-count').hidden = !step.active && !count && !panelState?.timedOut;
  const sent = panelState?.sendSummary || '已发送 0 条';
  if ($('basic-count').textContent !== sent) $('basic-count').textContent = sent;
}

function openBasicSettings() {
  panelControls?.openSettings();
  $('desktop-sidebar').scrollTop = 0;
}

function aiFeedback(text = '', kind = '') {
  $('ai-feedback').textContent = text;
  $('ai-feedback').dataset.kind = kind;
  $('ai-feedback').hidden = !text;
}

function setSelectOptions(select, items, current, fallback) {
  const options = items.map(item => ({ value: String(item.id), label: String(item.name || item.label || item.id) }));
  if (!options.length || (current && !options.some(item => item.value === current))) options.unshift({ value: current || '', label: current || fallback });
  const signature = JSON.stringify(options);
  if (select.dataset.options !== signature) {
    select.replaceChildren(...options.map(item => { const option = document.createElement('option'); option.value = item.value; option.textContent = item.label; return option; }));
    select.dataset.options = signature;
  }
  select.value = current || options[0]?.value || '';
}

function renderAI(next) {
  if (next && typeof next === 'object') {
    aiState = { ...aiState, ...next, chatgpt: { ...aiState.chatgpt, ...next.chatgpt }, speech: { ...aiState.speech, ...next.speech } };
  }
  const account = aiState.chatgpt;
  const speech = aiState.speech;
  const api = aiState.mode !== 'chatgpt-local';
  const cloudSpeech = aiState.mode === 'api';
  const blocked = !hasDesktop || !aiLoaded || sessionActive || Boolean(aiBusy);
  const signingIn = Boolean(account.signingIn || aiBusy === 'chatgpt-sign-in');
  document.body.dataset.aiMode = aiState.mode;
  document.body.dataset.aiReady = String(aiLoaded);
  $('ai-mode-picker').disabled = blocked || signingIn;
  document.querySelector(`input[name="ai-mode"][value="${api ? 'api' : 'chatgpt-local'}"]`).checked = true;
  $('chatgpt-connection').hidden = api;
  $('api-route-description').hidden = !api;
  $('api-speech-mode').disabled = blocked || signingIn;
  if (api) $('api-speech-mode').value = aiState.mode;
  $('local-speech-card').hidden = cloudSpeech;
  $('ai-route-note').textContent = sessionActive ? '当前正在陪聊，请先结束，再切换 AI 或账号。' : '账号连接和模型选择即时保存；切换前请先结束陪聊。';
  $('chatgpt-status').textContent = !aiLoaded ? '正在读取连接…' : signingIn ? '等待你在浏览器完成登录' : account.connected && account.sharing ? '已连接，可使用模型' : account.connected ? '已登录，待授权用量' : '尚未连接 ChatGPT';
  $('chatgpt-status-dot').dataset.ready = String(Boolean(account.connected && account.sharing));
  const label = typeof account.account === 'string' ? account.account : account.account?.label || account.account?.email || account.account?.name;
  $('chatgpt-account').textContent = account.error || label || (account.connected ? '使用当前 ChatGPT 账号' : '在官方页面登录，无需填写 API Key。');
  $('chatgpt-sign-in').hidden = signingIn || Boolean(account.connected && account.sharing);
  $('chatgpt-sign-in').textContent = account.connected ? '授权 ChatGPT 用量' : 'Continue with ChatGPT';
  $('chatgpt-sign-in').disabled = blocked || account.needsReset === true;
  $('chatgpt-reset').hidden = !account.needsReset;
  $('chatgpt-reset').disabled = blocked || signingIn;
  $('chatgpt-cancel-sign-in').hidden = !signingIn;
  $('chatgpt-cancel-sign-in').disabled = !hasDesktop || aiBusy === 'chatgpt-cancel-sign-in';
  $('chatgpt-sign-in-note').textContent = signingIn ? '请在已打开的官方页面选择账号并授权。完成后此处会自动更新，也可取消。' : '登录与授权在官方页面完成。聊天使用账号可用额度，测试也会消耗用量。';
  $('chatgpt-connected-controls').hidden = !account.connected;
  const accounts = Array.isArray(account.accounts) ? account.accounts : [];
  $('chatgpt-account-field').hidden = accounts.length < 2;
  setSelectOptions($('chatgpt-account-select'), accounts, account.activeAccountId || '', '当前账号');
  setSelectOptions($('chatgpt-model'), Array.isArray(account.models) ? account.models : [], aiState.chatgptModel || '', '使用账号默认模型');
  $('chatgpt-account-select').disabled = blocked || signingIn;
  $('chatgpt-model').disabled = blocked || !account.sharing || signingIn;
  $('chatgpt-test').disabled = blocked || !account.sharing || signingIn;
  $('chatgpt-test').textContent = aiBusy === 'chatgpt-test' ? '测试中…' : '测试聊天';
  $('chatgpt-usage').disabled = !hasDesktop || !aiLoaded || !account.connected;
  $('chatgpt-add-account').disabled = blocked || signingIn;
  $('chatgpt-sign-out').disabled = blocked || signingIn;
  const speechNames = { idle: '待准备', downloading: '下载中', loading: '加载中', ready: '已就绪', error: '需要重试', closed: '待加载' };
  $('local-speech-status').textContent = speechNames[speech.status] || '待准备';
  $('local-speech-message').textContent = speech.message || (speech.status === 'ready' ? '识音模型已就绪。直播声音在本机转写，只将文字交给聊天模型。' : speech.cached ? '识音模型已下载，加载后即可使用。声音在本机处理。' : '首次需下载约 80 MB 识音模型，以后复用。直播声音留在本机，不使用麦克风。');
  const preparing = ['downloading', 'loading'].includes(speech.status) || aiBusy === 'local-speech-prepare';
  $('local-speech-progress').hidden = !preparing;
  if (Number.isFinite(speech.progress)) $('local-speech-progress').value = Math.max(0, Math.min(100, speech.progress));
  else $('local-speech-progress').removeAttribute('value');
  $('local-speech-prepare').hidden = speech.status === 'ready';
  $('local-speech-prepare').disabled = blocked || preparing;
  $('local-speech-prepare').textContent = preparing ? '正在准备，请稍候…' : speech.status === 'error' ? '重试准备识音模型' : speech.cached ? '加载识音模型' : '下载并准备识音模型';
  $('ai-summary-title').textContent = api ? (cloudSpeech ? 'API 聊天 + 云端转写' : 'API 聊天 + 本地识音') : 'ChatGPT + 本地识音';
  $('ai-summary-detail').textContent = !aiLoaded ? '正在读取 AI 连接…' : api ? (cloudSpeech ? '查看聊天与转写配置' : '配置聊天服务和本地识音模型') : !account.connected ? '连接账号，无需 API Key' : !account.sharing ? '登录完成，继续授权模型用量' : speech.status === 'ready' ? '已准备好 · 点击管理连接' : speech.cached ? '已连接 · 开始陪聊时加载本地识音' : 'ChatGPT 已连接 · 还需准备识音';
  $('ai-privacy-note').textContent = cloudSpeech ? '音频片段会发送给转写 API。转写和最近弹幕会发送给聊天 API。' : `声音在本机转成文字。转写和最近弹幕会发送给${api ? '聊天 API' : ' ChatGPT'}。`;
  window.dispatchEvent(new Event('desktop-ai-state'));
}

async function aiCommand(type, payload = {}) {
  if (!hasDesktop || (aiBusy && !['chatgpt-cancel-sign-in', 'chatgpt-usage'].includes(type))) return;
  const resettingLogin = type === 'chatgpt-sign-out' && aiState.chatgpt.needsReset === true;
  const previousBusy = aiBusy;
  aiBusy = type;
  aiFeedback('');
  renderAI();
  try {
    const result = await desktop.command(type, payload);
    if (!result?.ok) throw new Error(result?.error || 'AI 连接操作未完成，请重试。');
    if (result.ai) { aiLoaded = true; renderAI(result.ai); }
    if (result.message) aiFeedback(result.message, 'success');
    else if (type === 'chatgpt-test') aiFeedback('聊天请求成功。实际直播中的回复质量仍需观察。', 'success');
    else if (type === 'chatgpt-sign-out') aiFeedback(resettingLogin ? '已备份此前的登录文件，请重新登录 ChatGPT。' : '已断开当前 ChatGPT 账号。其他已保存账号可单独选择并断开。', 'success');
    else if (type === 'ai-set-mode') aiFeedback('AI 接入方式已切换。', 'success');
    if (!result.ai && type !== 'chatgpt-usage') {
      const snapshot = await desktop.command('ai-get-state');
      if (snapshot?.ok && snapshot.ai) { aiLoaded = true; renderAI(snapshot.ai); }
    }
  } catch (error) {
    aiFeedback(error?.message || '连接失败，请重试。', 'error');
  } finally {
    if (aiBusy === type) aiBusy = type === 'chatgpt-usage' ? previousBusy : '';
    renderAI();
  }
}

function toolbarFeedback(text, status = '') {
  $('room-toolbar-status').dataset.status = status;
  $('room-toolbar-status').querySelector('span').textContent = text;
  $('room-toolbar-status').title = text;
}

function updateToolbarControls() {
  const standard = $('standard-room-button');
  const roomId = validStandardRoomId();
  standard.hidden = !roomId;
  standard.disabled = !hasDesktop || toolbarBusy || !roomId;
  standard.textContent = roomId ? `打开标准直播页 · ${roomId}` : '打开标准直播页';
  $('open-room-button').disabled = !hasDesktop || toolbarBusy;
  $('reload-room-button').disabled = !hasDesktop || toolbarBusy;
  $('logout-room-button').disabled = !hasDesktop || toolbarBusy;
  $('room-url').disabled = !hasDesktop || toolbarBusy;
  $('open-room-button').textContent = toolbarBusy ? '正在打开…' : '打开直播间 ↗';
}

function validStandardRoomId() {
  const id = roomStatus.standardRoomId;
  if (roomStatus.loading || !(typeof id === 'string' || Number.isSafeInteger(id))) return '';
  return /^[1-9]\d*$/.test(id) ? String(id) : '';
}

function updateRoomStatus(update = {}) {
  if (!update || typeof update !== 'object') return;
  if (update.url && update.url !== roomStatus.url) roomStatus.standardRoomId = '';
  roomStatus = { ...roomStatus, ...update };
  if (roomStatus.loading) roomStatus.standardRoomId = '';
  updateToolbarControls();
  // Focus leaves the URL field before the submit event. A late page or
  // login status in that interval must not substitute a different room.
  if (update.url && !roomInputDirty && document.activeElement !== $('room-url')) $('room-url').value = update.url;
  const notice = $('desktop-login-notice');
  notice.hidden = roomStatus.loggedIn === true && !roomStatus.error;
  notice.dataset.error = String(Boolean(roomStatus.error));
  notice.querySelector('p').textContent = roomStatus.error || (roomStatus.loggedIn === false
    ? '尚未登录 B 站。请先在左侧页面完成登录，再开始陪聊。'
    : '登录状态以左侧 B 站页面为准。已登录后，连接 AI、打开直播间即可开始。');
  if (roomStatus.error) toolbarFeedback('页面需要处理', 'error');
  else if (roomStatus.loading) toolbarFeedback('直播页面加载中', 'loading');
  else if (roomStatus.loggedIn === true) toolbarFeedback('已登录 B 站', 'ready');
  else toolbarFeedback(roomStatus.loggedIn === false ? '尚未登录 B 站' : '登录待确认');
  renderBasic();
}

function normalizeRoomUrl(value) {
  const text = String(value || '').trim();
  if (/^[1-9]\d*$/.test(text)) return `https://live.bilibili.com/${text}`;
  let url;
  try { url = new URL(text); } catch { throw new Error('请填写 B 站直播间链接，或直接输入房间号。'); }
  if (url.protocol !== 'https:' || url.hostname !== 'live.bilibili.com' || !/^\/(?:blanc\/)?[1-9]\d*\/?$/.test(url.pathname) || url.username || url.password || url.port) {
    throw new Error('请使用 https://live.bilibili.com/房间号 格式的直播间链接。');
  }
  return `https://live.bilibili.com${url.pathname.replace(/\/$/, '')}`;
}

async function roomCommand(type, payload = {}) {
  if (!hasDesktop || toolbarBusy) return;
  toolbarBusy = true;
  updateToolbarControls();
  toolbarFeedback(type === 'logout-room' ? '正在退出 B 站登录' : type === 'reload-room' ? '正在刷新直播页面' : '正在打开直播间', 'loading');
  try {
    const result = await desktop.command(type, payload);
    if (!result?.ok) throw new Error(result?.error || '直播页面操作未完成，请重试。');
    if (['open-room','open-standard-room','logout-room'].includes(type)) {
      roomInputDirty = false;
      $('room-url').value = result.roomStatus?.url || payload.url || roomStatus.url || '';
    }
    if (result.roomStatus) updateRoomStatus(result.roomStatus);
    else updateRoomStatus({ error: '', ...(payload.url ? { url: payload.url } : {}), ...(type === 'logout-room' ? { loggedIn: false } : {}) });
  } catch (error) {
    updateRoomStatus({ error: error?.message || '无法打开直播页面，请检查网络后重试。', loading: false });
  } finally { toolbarBusy = false; updateToolbarControls(); renderBasic(); }
}

function postCapture(type, payload) {
  if (!hasDesktop || unloaded) return Promise.resolve();
  try { return Promise.resolve(desktop.captureEvent(type, payload)); }
  catch (error) { return Promise.reject(error); }
}

async function stopRecord(record) {
  if (!record) return;
  record.cancelled = true;
  try {
    if (record.handle) await record.handle.stop();
    else if (record.promise) { const handle = await record.promise; await handle?.stop(); }
  } catch { /* A failed or cancelled startup has no capture left to retain. */ }
}

async function handleCapture(message) {
  if (!message || !['start', 'stop'].includes(message.type)) return;
  const generation = ++captureGeneration;
  const previous = activeCapture;
  activeCapture = null;
  if (message.type === 'stop') {
    await stopRecord(previous);
    await postCapture('result', { requestId: message.requestId, ok: true });
    return;
  }
  const record = { generation, sessionId: message.sessionId, cancelled: false, promise: null, handle: null };
  activeCapture = record;
  const current = () => !unloaded && !record.cancelled && activeCapture === record && captureGeneration === generation;
  try {
    await stopRecord(previous);
    if (!current()) throw new Error('音频连接已取消');
    if (typeof message.streamId !== 'string' || !message.streamId || typeof message.sessionId !== 'string' || !message.sessionId) throw new Error('直播声音授权无效，请重新开始。');
    record.promise = startCapture(message.streamId, {
      onSegment: async (blob, metadata) => {
        if (!current()) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!current()) return;
        await postCapture('segment', { sessionId: record.sessionId, bytes, metadata });
      },
      onLevel: level => { if (current()) void postCapture('level', { sessionId: record.sessionId, level }).catch(() => {}); },
      onActivity: activity => { if (current()) void postCapture('activity', { sessionId: record.sessionId, ...activity }).catch(() => {}); },
      onEnded: () => { if (current()) void postCapture('ended', { sessionId: record.sessionId }).catch(() => {}); },
      onError: error => { if (current()) void postCapture('error', { sessionId: record.sessionId, error: error?.message || '直播声音处理失败' }).catch(() => {}); },
    }, { monitorPlayback: false });
    record.handle = await record.promise;
    if (!current()) { await record.handle.stop(); throw new Error('音频连接已取消'); }
    await postCapture('result', { requestId: message.requestId, ok: true });
  } catch (error) {
    await stopRecord(record);
    if (activeCapture === record) activeCapture = null;
    await postCapture('result', { requestId: message.requestId, ok: false, error: error?.message || '无法连接直播声音' });
  }
}

if (hasDesktop) {
  globalThis.chrome = {
    runtime: {
      id: 'desktop',
      sendMessage(message) {
        const { target, type, ...payload } = message || {};
        if (target !== 'background' || typeof type !== 'string') return Promise.resolve({ ok: false, error: '无效的桌面操作' });
        if (['start','reconnect','resume'].includes(type) && (roomInputDirty || toolbarBusy || roomStatus.loading)) {
          return Promise.resolve({ ok: false, error: '请先打开并确认直播间，或在地址栏按 Esc 恢复当前地址。' });
        }
        if (power.epoch && ['start','reconnect','resume','send-now'].includes(type)) payload.powerEpoch = power.epoch;
        return Promise.resolve(desktop.command(type, payload)).then(result => {
          syncPower(result?.state);
          if (result?.state) { sessionActive = ['starting', 'listening', 'paused'].includes(result.state.status); renderAI(); }
          return result;
        });
      },
      onMessage: {
        addListener(listener) { stateListeners.add(listener); },
        removeListener(listener) { stateListeners.delete(listener); },
      },
    },
    // The desktop main process owns endpoint validation and all API requests.
    permissions: { request: async () => true },
  };
  const unstate = desktop.onState(state => {
    syncPower(state);
    sessionActive = ['starting', 'listening', 'paused'].includes(state?.status);
    renderAI();
    for (const listener of stateListeners) listener({ target: 'panel', type: 'state', state }, { id: 'desktop' });
    if (typeof state?.loggedIn === 'boolean') updateRoomStatus({ loggedIn: state.loggedIn });
  });
  const uncapture = desktop.onCapture(message => { void handleCapture(message).catch(() => {}); });
  if (typeof unstate === 'function') unsubscribers.push(unstate);
  if (typeof uncapture === 'function') unsubscribers.push(uncapture);
  if (typeof desktop.onAIState === 'function') {
    const unai = desktop.onAIState(next => { aiLoaded = true; renderAI(next); });
    if (typeof unai === 'function') unsubscribers.push(unai);
  }
  void aiCommand('ai-get-state');
  if (typeof desktop.onRoomStatus === 'function') {
    const unroom = desktop.onRoomStatus(updateRoomStatus);
    if (typeof unroom === 'function') unsubscribers.push(unroom);
  }
  if (typeof desktop.getVersion === 'function') {
    Promise.resolve(desktop.getVersion()).then(version => {
      const value = typeof version === 'string' ? version : version?.version;
      if (value) $('desktop-version').textContent = `桌面版 · ${String(value).slice(0, 30)}`;
    }).catch(() => {});
  }
}

$('room-url').addEventListener('input', () => {
  roomInputDirty = true;
  renderBasic();
});
$('room-url').addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  roomInputDirty = false;
  $('room-url').value = roomStatus.url || '';
  renderBasic();
});
$('room-form').addEventListener('submit', event => {
  event.preventDefault();
  try { void roomCommand('open-room', { url: normalizeRoomUrl($('room-url').value) }); }
  catch (error) { updateRoomStatus({ error: error.message, loading: false }); $('room-url').focus(); }
});
$('reload-room-button').addEventListener('click', () => { void roomCommand('reload-room'); });
$('standard-room-button').addEventListener('click', () => {
  const roomId = validStandardRoomId();
  if (roomId) void roomCommand('open-standard-room', { roomId });
});
$('logout-room-button').addEventListener('click', () => {
  if (!hasDesktop || toolbarBusy) return;
  if (window.confirm('退出 B 站登录？\n\n这会停止陪聊并清除应用内的 B 站登录状态。API 设置和密钥不会被删除。')) void roomCommand('logout-room');
});
$('return-to-chat').addEventListener('click', () => { $('close-settings').click(); });
$('ai-summary').addEventListener('click', () => { $('open-settings').click(); });
for (const radio of document.querySelectorAll('input[name="ai-mode"]')) radio.addEventListener('change', () => { if (radio.checked) void aiCommand('ai-set-mode', { mode: radio.value === 'api' ? $('api-speech-mode').value : radio.value }); });
$('api-speech-mode').addEventListener('change', event => { void aiCommand('ai-set-mode', { mode: event.target.value }); });
$('chatgpt-sign-in').addEventListener('click', () => { void aiCommand('chatgpt-sign-in', aiState.chatgpt.connected ? { enableSharing: true } : {}); });
$('chatgpt-add-account').addEventListener('click', () => { void aiCommand('chatgpt-sign-in', { addAccount: true }); });
$('chatgpt-cancel-sign-in').addEventListener('click', () => { void aiCommand('chatgpt-cancel-sign-in'); });
$('chatgpt-reset').addEventListener('click', () => {
  if (window.confirm('重置本机 ChatGPT 登录？将备份无法读取的登录文件，之后需要重新授权。')) void aiCommand('chatgpt-sign-out');
});
$('chatgpt-sign-out').addEventListener('click', () => {
  if (window.confirm('断开当前 ChatGPT 账号？\n\n这会清除本机保存的当前账号凭据，并尝试撤销授权。其他已保存账号、B 站登录和本地识音模型不会删除。')) void aiCommand('chatgpt-sign-out');
});
$('chatgpt-account-select').addEventListener('change', event => { void aiCommand('chatgpt-select-account', { accountId: event.target.value }); });
$('chatgpt-model').addEventListener('change', event => { void aiCommand('chatgpt-select-model', { model: event.target.value }); });
$('chatgpt-test').addEventListener('click', () => { void aiCommand('chatgpt-test'); });
$('chatgpt-usage').addEventListener('click', () => { void aiCommand('chatgpt-usage'); });
$('local-speech-prepare').addEventListener('click', () => { void aiCommand('local-speech-prepare'); });
$('copy-chat-service').addEventListener('click', () => {
  const baseUrl = $('chat-base-url').value.trim();
  const apiKey = $('chat-api-key').value.trim();
  const feedback = $('feedback');
  feedback.hidden = false;
  if (!baseUrl || !apiKey) {
    feedback.dataset.kind = 'error';
    feedback.textContent = '请先填写聊天服务的 API 地址和 Key，再复制到声音转文字。';
    (baseUrl ? $('chat-api-key') : $('chat-base-url')).focus();
    return;
  }
  $('transcription-base-url').value = baseUrl;
  $('transcription-base-url').dispatchEvent(new Event('input', { bubbles: true }));
  $('transcription-api-key').value = apiKey;
  $('transcription-test-result').hidden = true;
  feedback.dataset.kind = 'success';
  feedback.textContent = '地址和 Key 已复制，尚未保存。请单独确认转写模型，再保存设置。';
});
for (const id of ['open-settings', 'close-settings']) {
  $(id).addEventListener('click', () => { $('desktop-sidebar').scrollTop = 0; });
}
window.addEventListener('pagehide', () => {
  unloaded = true;
  captureGeneration++;
  const record = activeCapture;
  activeCapture = null;
  void stopRecord(record);
  for (const unsubscribe of unsubscribers) unsubscribe();
  stateListeners.clear();
}, { once: true });

updateToolbarControls();
let initialMode = 'basic';
try { if (localStorage.getItem(interfaceModeKey) === 'pro') initialMode = 'pro'; } catch { /* Use the default. */ }
setInterfaceMode(initialMode, false);
for (const input of document.querySelectorAll('input[name="interface-mode"]')) {
  input.addEventListener('change', () => { if (input.checked) setInterfaceMode(input.value); });
}
$('basic-ai-settings').addEventListener('click', openBasicSettings);
$('basic-action').addEventListener('click', () => {
  if (!panelControls || $('basic-action').disabled) return;
  switch (basicStep().action) {
    case 'room': $('room-url').focus(); $('room-url').select(); break;
    case 'open': $('room-form').requestSubmit(); break;
    case 'standard': $('standard-room-button').click(); break;
    case 'reopen': void roomCommand('open-room', { url: `https://live.bilibili.com/blanc/${panelState.room.roomId}` }); break;
    case 'retry': void aiCommand('ai-get-state'); break;
    case 'settings': openBasicSettings(); break;
    case 'prepare': openBasicSettings(); void aiCommand('local-speech-prepare'); break;
    case 'start': panelControls.startAuto(); break;
    case 'review': setInterfaceMode('pro', false); break;
    case 'stop': void panelControls.stop(); break;
  }
});
renderAI();
if (!hasDesktop) toolbarFeedback('桌面界面预览');
const { connectDesktopControls } = await import('../../extension/sidepanel.js');
panelControls = connectDesktopControls(next => { panelState = next; renderBasic(); });

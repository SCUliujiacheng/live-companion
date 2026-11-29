const {app,session}=require('electron');
const {readFileSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {pathToFileURL}=require('node:url');
const root=resolve(__dirname,'../../..');
globalThis.__desktopFixtureDiagnostics=[];
app.on('web-contents-created',(_event,contents)=>{
  contents.on('did-fail-load',(_event,code,description,url,isMainFrame)=>{
    if(isMainFrame)globalThis.__desktopFixtureDiagnostics.push({type:'load-error',code,description,url});
  });
});
app.whenReady().then(()=>{
  // Entire remote-page network is replaced only in this test entry point.
  const target=session.fromPartition('persist:bilibili-room');
  // Electron's protocol.handle adapter builds a WHATWG Request; its ByteString
  // headers reject the Chinese app-name token in Electron's default User-Agent
  // before our callback can run. This test-only ASCII UA fixes that adapter
  // limitation without changing the production room origin or security rules.
  target.setUserAgent('LiveCompanionIntegrationFixture/1.0');
  target.protocol.handle('https',request=>{
    globalThis.__desktopFixtureDiagnostics.push({type:'request',url:request.url});
    const url=new URL(request.url);
    if (url.origin === 'https://api.bilibili.com' && url.pathname === '/x/web-interface/nav') {
      return Response.json({code: 0, data: {isLogin: true, mid: 456, uname: '测试观众'}});
    }
    if (url.origin === 'https://api.live.bilibili.com' && url.pathname === '/room/v1/Room/get_info') {
      return Response.json({code: 0, data: {title: '隔离测试直播间', area_name: '聊天'}});
    }
    if(url.origin==='https://live.bilibili.com' && url.pathname==='/34'){
      // Event pages put the usable room inside a same-origin child frame.
      return new Response('<!doctype html><meta charset="utf-8"><title>赛事直播</title><iframe src="/blanc/12345"></iframe>',{headers:{'Content-Type':'text/html; charset=utf-8'}});
    }
    if(request.url==='https://live.bilibili.com/fixture/chinese-speech.wav'){
      return new Response(readFileSync(join(root,'tests/fixtures/chinese-speech.wav')), {headers:{'Content-Type':'audio/wav'}});
    }
    const html=readFileSync(join(__dirname,'room.html'),'utf8');
    // The shared counter survives navigation and catches a click in either
    // document while a pending reply's countdown is being cancelled.
    const ledger='<script>document.querySelector(".send-btn-wrapper").addEventListener("click",()=>{sessionStorage.fixtureSendCount=String(Number(sessionStorage.fixtureSendCount||0)+1);});</script>';
    return new Response(html.replace('</html>',ledger+'</html>'),{headers:{'Content-Type':'text/html; charset=utf-8'}});
  });
});
void import(pathToFileURL(join(root,'desktop/main.js')).href);

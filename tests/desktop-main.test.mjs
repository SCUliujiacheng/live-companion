import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import {createCapturePermissionGate} from '../desktop/capture-permission.js';

const UI='companion://app/desktop/ui/index.html';
async function fixture({failBoot=false,env={},argv=[]}={}){
  const windows=[],views=[],handles=new Map(),listeners=new Map(),dialogs=[],sent=[];
  let controller;
  const makeSession=()=>({setPermissionCheckHandler(fn){this.check=fn;},setPermissionRequestHandler(fn){this.request=fn;},clearStorageData:async()=>{}});
  const uiSession=makeSession();
  class Contents{
    constructor(session){this.session=session;this.url='about:blank';this.events=new Map();this.mainFrame={url:this.url};}
    getURL(){return this.url;}getTitle(){return '测试直播间';}isDestroyed(){return false;}
    async loadURL(url){if(failBoot&&url===UI)throw Error('sensitive-boot-token');this.url=url;this.mainFrame.url=url;}
    on(name,fn){this.events.set(name,fn);}setWindowOpenHandler(fn){this.open=fn;}
    getMediaSourceId(requester){assert.equal(requester,windows[0].webContents);return 'verified-source-id';}
    send(channel,payload){sent.push({target:this,channel,payload});}
    close(){}
  }
  class Window{
    constructor(){this.webContents=new Contents(uiSession);this.events=new Map();this.contentView={addChildView(){}};windows.push(this);}
    getContentSize(){return [1500,900];}isDestroyed(){return false;}on(name,fn){this.events.set(name,fn);}loadURL(url){return this.webContents.loadURL(url);}show(){}destroy(){}
  }
  class View{constructor({webPreferences}){this.webContents=new Contents(webPreferences.session);views.push(this);}setBounds(){}}
  class Controller{
    power={locked:false,suspended:false};
    interrupted=[];
    async powerEvent(type){this.interrupted.push(type);}
    constructor(dependencies){this.dependencies=dependencies;this.sessionId='session-one';this.room={roomId:'123',title:'测试'};this.state={status:'listening',singing:false};controller=this;}
    setRoom(room){this.room=room;this.sessionId=null;return Promise.resolve({ok:true});}
    command(){return Promise.resolve({ok:true});}onRoomEvents(){}onSegment(){}onLevel(){}onActivity(){}onCaptureEnded(){}
    safeError(){return '安全错误';}
  }
  const app={isPackaged:true,setName(){},setPath(name,value){this.paths??={};this.paths[name]=value;},requestSingleInstanceLock:()=>true,on(){},whenReady:()=>Promise.resolve(),getPath:()=>'/test-profile',getVersion:()=>'0.2.0',quit(){app.didQuit=true;}};
  const context=vm.createContext({
    powerMonitor:new EventEmitter(),AbortController,
    app,BrowserWindow:Window,WebContentsView:View,DesktopController:Controller,createSettingsStore:()=>({}),
    createAIRouter:()=>({generate(){},transcribe(){},ensureReady(){},getState:async()=>({}),command:async()=>({ok:true}),close:async()=>{}}),
    createCapturePermissionGate,
    ipcMain:{handle:(name,fn)=>handles.set(name,fn),on:(name,fn)=>listeners.set(name,fn)},
    protocol:{registerSchemesAsPrivileged(){},handle(){}},net:{},session:{fromPartition:()=>makeSession()},safeStorage:{},shell:{openExternal:async()=>{}},
    powerSaveBlocker:{start:()=>1,stop(){}},Menu:{buildFromTemplate:x=>x,setApplicationMenu(){}},dialog:{showErrorBox:(...args)=>dialogs.push(args)},
    readFile,join,resolve,relative,isAbsolute,fileURLToPath,pathToFileURL,URL,Response,Blob,Uint8Array,Map,Set,Promise,crypto,AbortSignal,setTimeout,clearTimeout,process:{env,argv},
  });
  const source=(await readFile(new URL('../desktop/main.js',import.meta.url),'utf8')).replace(/^import[^\n]*\n/gm,'').replaceAll('import.meta.url',JSON.stringify(new URL('../desktop/main.js',import.meta.url).href));
  vm.runInContext(source,context);await new Promise(resolve=>setImmediate(resolve));
  const initialRoomURL=views[0]?.webContents.getURL();
  if(views[0])await views[0].webContents.loadURL('https://live.bilibili.com/123');
  const uiEvent=()=>({sender:windows[0].webContents,senderFrame:windows[0].webContents.mainFrame});
  const roomEvent=()=>({sender:views[0].webContents,senderFrame:views[0].webContents.mainFrame});
  const finish=()=>vm.runInContext('for(const entry of roomPending.values())entry.finish({ok:false});for(const entry of capturePending.values())entry.finish({ok:false});',context);
  return {initialRoomURL,context,controller,windows,views,uiSession,handles,listeners,dialogs,sent,uiEvent,roomEvent,finish,app};
}

test('desktop interruption revokes the exact pending click and ignores other frames and messages',async t=>{
  const f=await fixture();t.after(f.finish);
  const permit=f.handles.get('room-allow-click');
  const request={sessionId:'session-one',roomId:'123',messageId:'queued',expiresAt:Date.now()+5000};
  assert.equal(permit(f.roomEvent(),request),false);
  const pending=f.controller.dependencies.roomCommand('send',request);
  assert.equal(permit(f.roomEvent(),request),true);
  assert.equal(permit(f.uiEvent(),request),false);
  assert.equal(permit(f.roomEvent(),{...request,messageId:'other'}),false);
  const events=['lock-screen','suspend','resume','unlock-screen'];
  for(const type of events){
    f.context.powerMonitor.emit(type);
    assert.equal(permit(f.roomEvent(),request),false);
  }
  assert.deepEqual(f.controller.interrupted,events);f.finish();await pending;
});

test('desktop main blocks room sends when the live URL or session no longer matches',async t=>{
  const f=await fixture();t.after(f.finish);const command=f.controller.dependencies.roomCommand;
  await f.views[0].webContents.loadURL('https://live.bilibili.com/456');
  const changed=await command('send',{sessionId:'session-one',roomId:'123',text:'不可发送',messageId:'one'});
  assert.equal(changed.ok,false);assert.equal(f.sent.filter(item=>item.channel==='room-command').length,0);
  await f.views[0].webContents.loadURL('https://live.bilibili.com/123');
  const stale=await command('send',{sessionId:'older-session',roomId:'123',text:'不可发送',messageId:'two'});
  assert.equal(stale.ok,false);assert.equal(f.sent.length,0);
});

test('offer only one current same-origin standard child and open its top-level page on explicit selection',async t=>{
  const f=await fixture();t.after(f.finish);
  const contents=f.views[0].webContents, call=f.handles.get('companion-command');
  const origin='https://live.bilibili.com';
  const good={url:origin+'/blanc/21622808?room_ui=embed',origin};
  const pick=id=>call(f.uiEvent(),{type:'open-standard-room',payload:{roomId:id}});
  await contents.loadURL(origin+'/34');
  contents.mainFrame.frames=[{url:'https://example.org/blanc/21622808',origin:'https://example.org'},
    {...good,origin:'null'},{...good,detached:true},{url:origin+'/21622808',origin}];
  assert.equal((await pick('21622808')).ok,false);
  contents.mainFrame.frames.push(good,{url:origin+'/blanc/789',origin});
  assert.equal((await pick('21622808')).ok,false,'multiple distinct destinations are ambiguous');
  contents.mainFrame.frames.pop();
  contents.events.get('did-frame-navigate')();
  assert.equal(f.sent.at(-1).payload.standardRoomId,'21622808');
  assert.equal((await pick('789')).ok,false,'a renderer cannot substitute a different room');
  contents.mainFrame.frames.pop();
  assert.equal((await pick('21622808')).ok,false,'removed frames invalidate stale buttons');
  contents.mainFrame.frames.push(good);
  assert.equal((await pick('21622808')).ok,true);
  assert.equal(contents.getURL(),origin+'/blanc/21622808','strip query and navigate in the primary room document');
  assert.equal(f.controller.sessionId,null,'old listening session ended before navigation');
  assert.equal((await pick('21622808')).ok,false,'standard rooms never reopen another embedded room');
});

test('desktop main permits an exact room-bound send and ignores a mismatched result frame',async t=>{
  const f=await fixture();t.after(f.finish);
  const pending=f.controller.dependencies.roomCommand('send',{sessionId:'session-one',roomId:'123',text:'自然接话',messageId:'one'});
  const request=f.sent.at(-1).payload;let complete=false;pending.then(()=>{complete=true;});
  f.listeners.get('room-result')({...f.roomEvent(),senderFrame:{url:'https://live.bilibili.com/123'}},{requestId:request.requestId,result:{ok:true}});
  await Promise.resolve();assert.equal(complete,false);
  f.listeners.get('room-result')(f.roomEvent(),{requestId:request.requestId,result:{ok:true}});
  assert.equal((await pending).ok,true);
});

test('attach identifies the viewer privately and gives the model the public room title',async t=>{
  const f=await fixture();t.after(f.finish);
  const seen=[];
  f.views[0].webContents.session.fetch=async(url,options)=>{
    seen.push([url,options.credentials]);
    const data=url.endsWith('/nav')?{isLogin:true,mid:123456,uname:'private account'}:{title:'周末决赛',area_name:'游戏赛事'};
    return Response.json({code:0,data});
  };
  const binding=f.controller.dependencies.roomCommand('attach',{roomId:'123',sessionId:'session-one'});
  await new Promise(resolve=>setImmediate(resolve));
  const request=f.sent.findLast(x=>x.channel==='room-command').payload;
  assert.equal(request.payload.viewerUid,'123456');
  assert.equal(request.payload.nickname,'private account');
  assert.deepEqual(seen,[['https://api.bilibili.com/x/web-interface/nav','include'],['https://api.live.bilibili.com/room/v1/Room/get_info?room_id=123','omit']]);
  f.listeners.get('room-result')(f.roomEvent(),{requestId:request.requestId,result:{ok:true,title:'通用网页标题'}});
  const result=await binding;
  assert.equal(result.title,'游戏赛事 · 周末决赛');
  assert.equal(JSON.stringify(result).includes('private account'),false);
});

test('anonymous Bilibili account response clears an obsolete login state',async t=>{
  const f=await fixture();t.after(f.finish);
  f.views[0].webContents.session.fetch=async()=>Response.json({code:-101,data:{isLogin:false}});
  const binding=f.controller.dependencies.roomCommand('attach',{roomId:'123',sessionId:'session-one'});
  await new Promise(resolve=>setImmediate(resolve));
  const request=f.sent.findLast(x=>x.channel==='room-command').payload;
  assert.equal(request.payload.viewerUid,'');
  f.listeners.get('room-result')(f.roomEvent(),{requestId:request.requestId,result:{ok:true}});
  await binding;
  assert.equal(f.sent.findLast(x=>x.channel==='companion-room-status').payload.loggedIn,false);
});

test('desktop grants only its own single-use source capture and never general microphone permission',async t=>{
  const f=await fixture();t.after(f.finish);const wc=f.windows[0].webContents,source=f.views[0].webContents;
  const details={isMainFrame:true,requestingUrl:source.getURL(),securityOrigin:'companion://app/',mediaTypes:[]};
  const requestPermission=(target,options)=>{let allowed;target.session.request(target,'media',value=>{allowed=value;},options);return allowed;};
  assert.equal(requestPermission(source,details),false);
  const opening=f.controller.dependencies.captureStart('session-one');
  assert.equal(f.uiSession.check(wc,'media','companion://app/',{isMainFrame:true,mediaType:'audio',requestingUrl:UI}),false);
  assert.equal(requestPermission(source,{...details,mediaTypes:['audio']}),false);
  assert.equal(requestPermission(source,{...details,securityOrigin:'https://live.bilibili.com'}),false);
  assert.equal(requestPermission(source,details),true);
  assert.equal(requestPermission(source,details),false);
  const request=f.sent.at(-1).payload;f.listeners.get('companion-capture-event')(f.uiEvent(),{type:'result',payload:{requestId:request.requestId,ok:true}});assert.equal((await opening).ok,true);
});

test('AI account operations require the trusted main UI and route changes stop at an active session',async t=>{
  const f=await fixture();t.after(f.finish);const handle=f.handles.get('companion-command');
  assert.equal((await handle(f.roomEvent(),{type:'chatgpt-sign-in'})).ok,false);
  assert.equal((await handle(f.uiEvent(),{type:'ai-set-mode',payload:{mode:'api'}})).ok,false);
  assert.equal((await handle(f.uiEvent(),{type:'ai-get-state'})).ok,true);
  assert.equal((await handle(f.uiEvent(),{type:'chatgpt-cancel-sign-in'})).ok,true);
});

test('desktop capture startup rejects stale sessions before creating a media source',async t=>{
  const f=await fixture();t.after(f.finish);
  assert.equal((await f.controller.dependencies.captureStart('expired')).ok,false);assert.equal(f.sent.length,0);
});

test('desktop transport send exceptions release pending entries and return a safe failure',async t=>{
  const f=await fixture();t.after(f.finish);f.views[0].webContents.send=()=>{throw Error('sensitive-page-details');};
  const result=await f.controller.dependencies.roomCommand('send',{sessionId:'session-one',roomId:'123',text:'接话',messageId:'one'});
  assert.equal(result.ok,false);assert.doesNotMatch(result.error,/sensitive-page-details/);assert.equal(vm.runInContext('roomPending.size',f.context),0);
});

test('desktop boot failure shows a safe actionable dialog before exiting',async()=>{
  const f=await fixture({failBoot:true});assert.equal(f.app.didQuit,true);assert.equal(f.dialogs.length,1);assert.match(f.dialogs[0].join(' '),/启动/);assert.doesNotMatch(f.dialogs[0].join(' '),/sensitive-boot-token/);
});


test('packaged smoke requires explicit switch, opt-in, and absolute disposable profile',async()=>{
  const directory=resolve('/tmp/package-smoke-profile');
  const env={LIVE_COMPANION_PACKAGE_SMOKE:'1',LIVE_COMPANION_TEST_USER_DATA:directory};
  const smoke=await fixture({env,argv:['app','--package-smoke']});
  assert.equal(smoke.app.paths?.userData,directory);
  assert.equal(smoke.initialRoomURL,'about:blank');
  assert.equal(vm.runInContext('packageSmoke',smoke.context),true);
  for(const options of [{env},{env:{...env,LIVE_COMPANION_PACKAGE_SMOKE:'0'},argv:['--package-smoke']},{env:{...env,LIVE_COMPANION_TEST_USER_DATA:'relative'},argv:['--package-smoke']}]){
    const ordinary=await fixture(options);
    assert.equal(ordinary.app.paths?.userData,undefined);
    assert.equal(ordinary.initialRoomURL,'https://www.bilibili.com/');
    assert.equal(vm.runInContext('packageSmoke',ordinary.context),false);
  }
});

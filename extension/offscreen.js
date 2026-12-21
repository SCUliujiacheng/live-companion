import {ConversationPolicy} from './core/policy.js';
import {generateReply,transcribeAudio} from './core/provider.js';
import {CompanionEngine} from './core/engine.js';
import {startCapture} from './audio/capture.js';

let engine=null,capture=null,sessionId=null,timer=null,settings=null,audioAbort=null,queued=null,audioEpoch=0,audioErrors=0,captureFailed=false;
let audioAfter=0;
const backgroundUrl=chrome.runtime.getURL('background.js');
function dispatch(message){return chrome.runtime.sendMessage({target:'background',...message});}
function clearAudio(){audioEpoch++;audioAfter=Date.now();audioAbort?.abort();audioAbort=null;queued=null;}
function stop(){
  clearAudio();clearInterval(timer);timer=null;
  const previous=capture;
  engine?.stop();capture=null;engine=null;sessionId=null;settings=null;
  previous?.stop();
}
async function segment(blob,metadata={}){
  if(!engine||engine.checkDeadline()||engine.state.status!=='listening'||engine.state.singing)return;
  if(!Number.isFinite(metadata.at)||metadata.at<audioAfter||Date.now()-metadata.at>=20_000||metadata.at>Date.now()+1000)return;
  // Retain at most the newest segment while a request is in flight.
  if(audioAbort){queued={blob,metadata};return;}
  const epoch=audioEpoch;const currentEngine=engine;const controller=new AbortController();audioAbort=controller;
  const capturedAt=metadata.at||Date.now();
  try{
    const result=await transcribeAudio(settings,blob,{signal:controller.signal});
    if(epoch!==audioEpoch||engine!==currentEngine||engine.state.status!=='listening')return;
    audioErrors=0;const text=typeof result==='string'?result:result?.text;
    if(text?.trim()&&Date.now()-capturedAt<20000){
      engine.addEvents([{id:crypto.randomUUID(),kind:'speech',text:text.trim(),user:'主播',at:capturedAt}]);
      void engine.tick();
    }
  }catch(error){
    if(epoch===audioEpoch&&!controller.signal.aborted&&engine===currentEngine){
      audioErrors++;engine.log(`语音转写失败：${error.message}`,'error');
      if(audioErrors>=3){engine.state.error=error.message;engine.pause('连续转写失败，已暂停接话');clearAudio();}
    }
  }finally{
    if(audioAbort===controller){
      audioAbort=null;
      const next=queued;queued=null;
      if(next&&epoch===audioEpoch)void segment(next.blob,next.metadata);
    }
  }
}
async function start(message){
  stop();sessionId=message.sessionId;settings=message.settings;captureFailed=false;audioErrors=0;
  const id=sessionId;
  engine=new CompanionEngine({settings,policy:new ConversationPolicy(settings),generate:generateReply,
    send:(text,meta)=>dispatch({type:'send',text,...meta}),
    onLimit:()=>{if(id===sessionId)clearAudio();},
    onDeadline:()=>{
      if(id!==sessionId)return;
      // Release capture locally even if the service worker is currently asleep.
      stop();
      dispatch({type:'deadline',sessionId:id}).catch(()=>{});
    },
    emit:state=>{
      if(id===sessionId&&state.status!=='idle')dispatch({type:'state',sessionId:id,state}).catch(()=>{});
    }});
  const current=()=>sessionId===id&&!captureFailed;
  const disconnected=error=>{
    if(!current())return;
    captureFailed=true;clearAudio();
    engine.captureLost(error?.message);
  };
  try{
    const opened=await startCapture(message.streamId,{
      onSegment:(blob,meta)=>{if(current())void segment(blob,meta);},
      onLevel:level=>{if(current())engine.state.level=level;},
      onActivity:value=>{if(current())engine.setActivity(value);},
      onEnded:disconnected,onError:disconnected
    });
    if(!current()){opened.stop();throw new Error('声音连接已取消');}
    capture=opened;
    engine.start({sessionId,room:message.room,mode:message.mode,budget:message.budget});
    timer=setInterval(()=>{if(engine){void engine.tick();engine?.publish();}},1000);
    return {ok:true};
  }catch(error){if(sessionId===id)stop();throw error;}
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message?.target!=='offscreen'||sender.id!==chrome.runtime.id||sender.url!==backgroundUrl)return;
  (async()=>{
    if(message.type==='start')return start(message);
    if(message.sessionId&&message.sessionId!==sessionId)return {ok:false,error:'监听会话已改变'};
    if(message.type==='stop'){await stop();return {ok:true};}
    if(!engine)return {ok:false,error:'尚未开始监听'};
    switch(message.type){
      case 'events':if(message.sessionId===sessionId)engine.addEvents(message.events);break;
      case 'pause':clearAudio();engine.pause();break;
      case 'resume':if(captureFailed)return {ok:false,error:'音频连接已结束，请先停止，再重新开始监听'};clearAudio();audioErrors=0;engine.resume();break;
      case 'cancel':engine.cancel();break;
      case 'singing':clearAudio();engine.setSinging(message.value);break;
      case 'send-now':return engine.sendNow(message.candidateId);
      case 'snapshot':return {ok:true,state:engine.state,sessionId};
      default:return {ok:false,error:'未知操作'};
    }
    return {ok:true};
  })().then(respond,error=>respond({ok:false,error:error.message}));return true;
});

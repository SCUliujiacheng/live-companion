import { hasSpeechContent, supersedesSpeech } from './topic.js';

const SOURCE_LIFETIME_MS = 30_000;
const SPEECH_GAP_MS = 60_000;
const CANDIDATE_LIFETIME_MS = 20_000;
const LIMIT_REACHED = '已达本次发送上限，请结束陪聊后重新开始';

export class CompanionEngine {
  constructor({settings,policy,generate,send,emit,onLimit,onDeadline,now=Date.now}) {
    Object.assign(this,{settings,policy,generate,send,emit,onLimit,onDeadline,now});
    this.epoch=0; this.controller=null; this.topic=null; this.sending=false; this.lastAttempt=-Infinity;
    this.state={status:'idle',room:null,mode:'review',singing:false,level:0,events:[],logs:[],pending:null,sentCount:0,sendAttempts:0,sendLimit:settings.sendLimit||0,error:'',activity:'等待开始'};
  }
  publish(){this.emit({...this.state,events:[...this.state.events],logs:[...this.state.logs]});}
  log(text,level='info'){this.state.logs=[...this.state.logs,{id:crypto.randomUUID(),at:this.now(),text,level}].slice(-40);this.publish();}
  start({sessionId,room,mode,budget}) {
    this.sessionId=sessionId;
    // Wall time includes silence, pauses, reconnect attempts and system sleep.
    const deadline=budget?.deadline || (this.settings.sessionMinutes ? this.now()+this.settings.sessionMinutes*60000 : 0);
    if(deadline && deadline<=this.now())throw new Error('本次陪聊已到时，请重新开始');
    this.state.deadline=deadline;
    this.timedOut=false;
    this.resetSpeech();
    if(budget){
      this.state.sendAttempts=budget.sendAttempts;
      this.state.sentCount=budget.sentCount;
      // Even a lost acknowledgement may have resulted in a public message.
      if(budget.sendAttempts)this.policy.lastSentAt=this.now();
    }
    Object.assign(this.state,{status:'listening',room,mode:budget?'review':mode,recoveryId:null,error:'',
      activity:budget?'已重新连接，等待新话题，发送前由你确认':'听主播说话中'});
    this.publish();
  }
  checkDeadline(){
    if(this.timedOut)return true;
    if(!this.state.deadline||this.state.status==='idle'||this.now()<this.state.deadline)return false;
    this.timedOut=true;
    this.stop();
    this.onDeadline?.();
    return true;
  }
  captureLost(message){
    if(this.checkDeadline())return;
    this.state.recoveryId=crypto.randomUUID();
    this.state.error=message||'直播声音已断开';
    this.state.level=0;
    this.state.singing=false;
    this.pause(this.limitReached?LIMIT_REACHED:'声音已断开，重连后需逐句确认发送');
  }
  invalidate(throughSequence,cooldownMs){this.epoch++;this.controller?.abort();this.controller=null;this.topic=null;this.state.pending=null;this.policy.cancelPending(this.now(),throughSequence,cooldownMs);}
  pause(reason='已暂停接话'){this.invalidate();this.policy.resetContext();this.resetSpeech();Object.assign(this.state,{status:'paused',activity:reason,pausedReason:reason});this.publish();}
  get limitReached(){return this.state.sendLimit>0 && this.state.sendAttempts>=this.state.sendLimit;}
  resume(){
    if(this.checkDeadline())throw new Error('本次陪聊已到时，请重新开始');
    if(this.limitReached)throw new Error(LIMIT_REACHED);
    this.invalidate();this.resetSpeech();this.state.pausedReason='';this.state.status='listening';this.state.error='';this.state.activity='等待新的话题';this.publish();}
  stop(){this.invalidate();this.resetSpeech();this.state.status='idle';this.state.level=0;this.state.activity=this.timedOut?'定时结束，已停止监听':'已停止监听';this.publish();}
  cancel(reason='已取消本条回复'){this.invalidate();this.log(reason);}
  setSinging(value){this.invalidate();this.policy.resetContext();this.resetSpeech();this.state.singing=Boolean(value);this.state.activity=value?'唱歌中，暂不接话':'等待新的话题';this.publish();}
  resetSpeech(){
    this.lastSpeechAt=null;
    this.speechDeadline=this.now()+SPEECH_GAP_MS;
    this.state.waitingForVoice=false;
  }
  checkSpeechGap(now){
    if(this.state.waitingForVoice||this.state.singing||this.sending||now<this.speechDeadline)return;
    // A track delivering silence is still connected. Stop spending chat
    // requests, but keep listening and retain local send and duplicate limits.
    this.invalidate(undefined,0);
    this.policy.resetContext();
    this.lastSpeechAt=null;
    this.state.waitingForVoice=true;
    this.state.activity='1 分钟未识别到清晰语音，已停止生成。请检查播放和音量，听到新内容后继续。';
    this.publish();
  }
  setActivity(value){
    const speaking=Boolean(value.speaking);
    if(speaking&&!this.speaking)this.activityAt=this.now();
    this.speaking=speaking;
  }
  addEvents(events){
    if(this.checkDeadline()||this.state.status!=='listening')return;
    const now=this.now();
    this.checkSpeechGap(now);
    for(const event of events){
      if(this.policy.avoids(event?.text)||this.policy.avoids(event?.user)){
        // A chat message alone cannot silence the whole room. A switch in
        // the broadcaster's speech must also invalidate pending/in-flight work.
        if(event?.kind==='speech'){
          this.invalidate(undefined,0);
          this.policy.resetContext();
          this.resetSpeech();
          this.state.activity='已避开本段话题，等待新的主播语音';
        }
        continue;
      }
      // Keep chat visible in the panel, without forwarding a silent room's
      // backlog when the broadcaster finally returns.
      if(this.state.waitingForVoice && event?.kind==='speech')this.policy.resetContext();
      const previousSequence=this.policy.sequence;
      if(!this.policy.addEvent(event))continue;
      const accepted=this.policy.events.at(-1);
      this.state.events=[...this.state.events,accepted].slice(-100);
      const speech=accepted.kind==='speech' && hasSpeechContent(accepted.text);
      if(speech&&!this.state.singing&&accepted.at<=now+1000&&accepted.at>now-SPEECH_GAP_MS){
        this.lastSpeechAt=Math.max(this.lastSpeechAt??-Infinity,accepted.at);
        this.speechDeadline=this.lastSpeechAt+SPEECH_GAP_MS;
        if(this.state.waitingForVoice)this.state.activity='已听到新语音，继续听';
        this.state.waitingForVoice=false;
      }
      if(!this.topic)continue;
      // Speech carries the start time of its audio chunk. Chat arriving while
      // that chunk was being transcribed must not mask a genuine topic change.
      const changedTopic=accepted.kind==='speech' && accepted.at>=this.topic.latestSpeechAt &&
        supersedesSpeech(accepted.text,[this.topic.sourceText,this.state.pending?.text]);
      if((accepted.kind==='self' && accepted.at>=this.topic.latestAt) || changedTopic){
        this.invalidate(previousSequence,changedTopic?0:undefined);
        this.state.activity='话题已更新，继续听';
        if(changedTopic)this.log('主播已聊到新内容，跳过上一句');
      }else if(speech && accepted.at>this.topic.latestSpeechAt){
        this.topic.latestSpeechAt=accepted.at;
      }
    }
    this.publish();
  }
  async tick(){
    if(this.checkDeadline()||this.state.status!=='listening'||this.state.singing||this.sending)return;
    const now=this.now();
    this.checkSpeechGap(now);
    if(this.lastSpeechAt===null)return;
    if(this.state.pending){
      if(now>=this.state.pending.expiresAt){this.expire();return;}
      if(this.state.mode==='auto'&&now>=this.state.pending.dueAt)await this.sendNow(this.state.pending.id);
      return;
    }
    if(this.controller||now-this.lastAttempt<3500||!this.policy.canGenerate(now))return;
    const cutoff=Math.min(this.speechDeadline,this.state.deadline||Infinity);
    if(this.state.mode==='auto'&&now+this.settings.countdownSec*1000>=cutoff)return;
    // Wait briefly at the onset of speech; sustained music must not block the model forever.
    if(this.speaking&&now-(this.activityAt||0)<1200)return;
    this.lastAttempt=now;const epoch=this.epoch;
    const context=this.policy.getContext(now);
    const latestAt=Math.max(...context.filter(event=>event.kind!=='self').map(event=>event.at));
    const byTime=context.filter(event=>event.kind!=='self').sort((a,b)=>b.at-a.at);
    const speech=byTime.find(event=>event.kind==='speech' && hasSpeechContent(event.text));
    const topic={sequence:this.policy.sequence,latestAt,latestSpeechAt:speech?.at??-Infinity,sourceText:(speech||byTime[0]).text,expiresAt:Math.min(latestAt+SOURCE_LIFETIME_MS,cutoff)};
    this.topic=topic;
    const controller=new AbortController();this.controller=controller;
    this.state.activity='正在想一句合适的回应';this.publish();
    try{
      const candidate=await this.generate(this.settings,context,{signal:controller.signal,roomTitle:this.state.room?.title,recentReplies:this.policy.recentReplies(now)});
      if(epoch!==this.epoch||this.checkDeadline()||this.state.status!=='listening')return;
      const createdAt=this.now();
      this.checkSpeechGap(createdAt);
      if(epoch!==this.epoch)return;
      if(createdAt>=topic.expiresAt){this.expire();return;}
      const decision=this.policy.consider(candidate,createdAt,topic.sequence);
      if(decision.ok){
        this.state.pending={id:crypto.randomUUID(),text:decision.text,reason:decision.reason,createdAt,dueAt:createdAt+this.settings.countdownSec*1000,expiresAt:Math.min(topic.expiresAt,createdAt+CANDIDATE_LIFETIME_MS)};
        this.state.activity=this.state.mode==='auto'?'准备接话，可随时取消':'回复已准备好，等你发送';
        this.log(`候选：${decision.text}`);
      }else{
        this.topic=null;this.state.activity='继续听，暂不插话';
        this.log(candidate.action==='wait' && candidate.reason && !this.policy.avoids(candidate.reason)
          ? candidate.reason : decision.reason);
      }
    }catch(error){
      if(epoch===this.epoch&&!controller.signal.aborted){this.state.error=error.message;this.pause('AI 请求失败，已暂停接话');this.log(error.message,'error');}
    }finally{if(this.controller===controller)this.controller=null;this.publish();}
  }
  expire(){this.invalidate(this.topic?.sequence);this.state.activity='继续听新的话题';this.log('话题已过，跳过这条回复');}
  async sendNow(candidateId){
    if(this.checkDeadline())return {ok:false,error:'本次陪聊已到时'};
    if(this.limitReached)return {ok:false,error:LIMIT_REACHED};
    const p=this.state.pending;
    if(!p||this.sending||this.state.status!=='listening'||this.state.singing)return {ok:false,error:'没有可发送的回复'};
    if(!p.id||candidateId!==p.id)return {ok:false,error:'候选已更新，请核对新回复后再发送'};
    if(this.now()>=p.expiresAt){this.expire();return {ok:false,error:'回复已过期'};}
    const epoch=this.epoch;this.sending=true;this.topic=null;this.state.pending=null;
    // Reserve before handing off. A late, lost or cancelled acknowledgement
    // cannot prove that the page did not already click the send button.
    this.state.sendAttempts++;this.publish();
    try{
      const result=await this.send(p.text,{sessionId:this.sessionId,messageId:p.id,expiresAt:p.expiresAt});
      if(epoch!==this.epoch)return {ok:false,error:'会话已改变'};
      if(!result?.ok){this.state.error=result?.error||'发送结果不确定';this.pause('发送未确认，已暂停；请查看直播间');this.log(this.state.error,'error');return result;}
      this.policy.markSent(p.text,this.now());this.state.sentCount++;
      this.state.events=[...this.state.events,{id:crypto.randomUUID(),kind:'self',text:p.text,user:this.settings.nickname||'我',at:this.now()}].slice(-100);
      this.state.activity='已发送，继续听';this.log('已发送一条弹幕');return {ok:true};
    }catch(error){
      if(epoch!==this.epoch)return {ok:false,error:'会话已改变'};
      this.state.error=error.message;this.pause('发送未确认，已暂停；请查看直播间');return {ok:false,error:error.message};
    }finally{
      // A late or lost response can follow a public post. Keep the same
      // spacing on resume, without adding an unconfirmed message to sentCount.
      this.policy.lastSentAt=this.now();
      this.sending=false;
      if(this.limitReached && this.state.status!=='idle'){
        this.pause(LIMIT_REACHED);
        this.onLimit?.();
        this.log(LIMIT_REACHED);
      }else this.publish();
    }
  }
}

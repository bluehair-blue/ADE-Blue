// Pi 콘솔 안에서 도는 세 모델 협의의 진행기.
// 디렉터(Pi에서 고른 모델)가 안건을 정하면 두 모델의 의견을 기존 팀 분배로 모으고,
// 각 단계를 triad 이벤트로 ADE에 보낸다. 구버전 TriadFlow의 MCP 서버와 채팅 서버는 쓰지 않는다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {ATTENTION_LEVELS,THINKING_LEVELS,providerIds,providerSchema} from './team-tools.mjs';
import {consultSeats} from './connections.mjs';

export const MAX_ROUNDS=2,SEAT_COUNT=2;
export const TRIAD_STATUS_ON='협의 켜짐',TRIAD_STATUS_OFF='협의 꺼짐',TRIAD_STATUS_ONCE='다음 지시만 협의';
export const TRIAD_MODES=['on','off','once'];
// 세션 파일에 남기는 설정 기록의 종류와, Pi를 다시 열어도 남는 설정 파일의 이름.
export const TRIAD_ENTRY='ade_triad_settings',TRIAD_FILE='pi-triad.json';
export const SEAT_AUTO='디렉터가 정함';
// 디렉터가 의견을 모으지 않고 끝내려 할 때 한 번만 넣는 안내.
export const TRIAD_REMINDER='Consultation mode is ON for this instruction, but no opinions were collected. Define the agenda and call consult_models now, then record your decision with conclude_consultation before the final answer.';

const output=value=>({content:[{type:'text',text:JSON.stringify(value)}],details:value});
const short=(text,limit)=>{const chars=[...String(text??'').replace(/\s+/g,' ').trim()];return chars.length>limit?chars.slice(0,limit-1).join('')+'…':chars.join('');};
const text=value=>typeof value==='string'?value.trim():'';

/** 따로 고르지 않았을 때의 두 자리. 설정의 defaults.consult 순서(비었으면 연결 목록 순서)에서 디렉터가 아닌 앞의 둘이다. */
export function defaultSeats(director,providers){
 return consultSeats(director,providers).map(seat=>seat.connection);
}

/** 자리마다 사용자가 정한 값, 디렉터가 고른 값, 기본값 순서로 채운다. */
export function planSeats({director,preset=[],requested=[],providers}={}){
 const defaults=consultSeats(director,providers),seats=[];
 for(let i=0;i<SEAT_COUNT;i++){
  const user=preset?.[i],asked=requested?.[i],extra={...(text(asked?.focus)?{focus:asked.focus.trim()}:{}),...(asked?.attention?{attention:asked.attention}:{})};
  if(user?.provider)seats.push({provider:user.provider,...(user.model?{model:user.model}:{}),...(user.thinkingLevel?{thinkingLevel:user.thinkingLevel}:{}),...extra,source:'user'});
  else if(asked?.provider)seats.push({provider:asked.provider,...(asked.model?{model:asked.model}:{}),...(asked.thinkingLevel?{thinkingLevel:asked.thinkingLevel}:{}),...extra,source:'director'});
  else seats.push({...extra,source:'default'});
 }
 // 기본 자리는 이미 채워진 공급자와 겹치지 않게 고른다.
 for(const seat of seats)if(!seat.provider){const taken=new Set(seats.map(other=>other.provider).filter(Boolean)),spec=defaults.find(spec=>!taken.has(spec.connection))??defaults[seats.indexOf(seat)];if(spec)Object.assign(seat,{provider:spec.connection,...(spec.model?{model:spec.model}:{}),...(spec.thinkingLevel?{thinkingLevel:spec.thinkingLevel}:{})});}
 return seats;
}

/** 연결이 확인된 모델인지 본다. 문제가 없으면 빈 문자열, 있으면 사용자에게 보일 사유. */
export function seatProblem(seat,catalog){
 const provider=catalog?.providers?.find(item=>item.id===seat.provider);
 if(!provider)return `알 수 없는 공급자입니다: ${seat.provider}`;
 const label=provider.label||provider.id;
 if(!provider.available)return `${label} 연결이 확인되지 않았습니다${provider.reason?' · '+provider.reason:''}`;
 if(seat.model&&provider.models&&!provider.models.some(model=>model.id===seat.model))return `${label}에 연결된 모델이 아닙니다: ${seat.model}`;
 const levels=provider.models?.find(model=>model.id===(seat.model||provider.defaultModel))?.thinkingLevels;
 if(seat.thinkingLevel&&levels?.length&&!levels.includes(seat.thinkingLevel))return `${seat.model||provider.defaultModel}의 추론 수준: ${levels.join(', ')}`;
 return '';
}

/** 의견을 낼 모델에게 주는 지시. 참여자는 디렉터의 대화를 볼 수 없으므로 필요한 것을 모두 담는다. */
export function opinionInstruction({agenda,context,focus,previous,round=1}){
 return [
  `Consultation opinion · round ${round}`,
  "You are one of two independent advisers to the director of this project. Give your own view; you cannot see the other adviser's answer. This is a read-only task: inspect files when it helps, but do not create, edit or delete anything and do not delegate.",
  `Agenda:\n${agenda}`,
  text(context)?`Context from the director:\n${context.trim()}`:'',
  text(focus)?`Focus for you:\n${focus.trim()}`:'',
  text(previous)?`Earlier round, as summarised by the director:\n${previous.trim()}`:'',
  'Reply in the language of the agenda with: 1) your position in one or two sentences; 2) the reasons and the evidence you checked (file paths or facts); 3) risks and what could prove you wrong; 4) what you would do next. Say plainly where you are unsure. Do not pad.',
 ].filter(Boolean).join('\n\n');
}

/**
 * request(name,args,signal,onUpdate): ADE 서버의 팀 요청(team_models, delegate_tasks)을 보낸다.
 * emit(type,data): 실행 기록 이벤트를 ADE로 보낸다. getDirector(): 지금 Pi에서 고른 모델.
 * getPreset(): 사용자가 자리마다 정해 둔 모델(2단계). isEnabled(): 다음 지시를 협의로 처리할지.
 */
export function createTriad({request,emit=()=>{},getDirector=()=>({}),getPreset=()=>[],isEnabled=()=>true,setStatus=()=>{},idleLabel=()=>isEnabled()?TRIAD_STATUS_ON:undefined,maxRounds=MAX_ROUNDS}){
 let state=null,collecting=false,reminded=false;
 const send=(phase,data={})=>{if(!state)return;try{void Promise.resolve(emit('triad',{phase,triadId:state.id,...data})).catch(()=>{});}catch{}};
 const purpose=value=>{try{void Promise.resolve(emit('purpose',{purpose:value})).catch(()=>{});}catch{}};
 const label=()=>collecting&&state?`협의 · 의견 수집 ${state.rounds.length}/${maxRounds}`:idleLabel();
 const refreshStatus=()=>{try{setStatus(label());}catch{}};
 const shown=({provider,model,thinkingLevel,attention,source})=>({provider,...(model?{model}:{}),...(thinkingLevel?{thinkingLevel}:{}),attention:attention||'normal',source});
 const tally=()=>{const opinions=state.rounds.flatMap(round=>round.opinions);return {opinionsUsed:opinions.filter(opinion=>opinion.status==='completed').length,opinionsFailed:opinions.filter(opinion=>opinion.status!=='completed').length+state.rounds.reduce((count,round)=>count+round.unavailable.length,0)};};

 // 새 실행이 시작될 때 부른다. 협의가 꺼져 있으면 아무것도 만들지 않는다.
 function runStarted({runId,instruction=''}={}){
  collecting=false;reminded=false;
  state=isEnabled()?{id:crypto.randomUUID(),runId,agenda:'',purpose:'',rounds:[],blocked:false,decided:false}:null;
  refreshStatus();
  if(state){const director=getDirector();send('started',{instruction:short(instruction,200),maxRounds,director:{provider:director.provider,model:director.model,thinkingLevel:director.thinkingLevel}});}
 }

 async function consult(args={},signal,onUpdate){
  if(!state)return output({dispatched:false,reason:isEnabled()?'이 지시는 협의 없이 시작했습니다. 협의는 다음 지시부터 적용됩니다.':'협의가 꺼져 있습니다.',guidance:'Decide and proceed on your own.'});
  if(collecting)return output({dispatched:false,reason:'이미 의견을 모으는 중입니다. 같은 요청을 다시 보내지 않았습니다.',guidance:'Wait for the running consult_models call to return.'});
  if(state.decided)return output({dispatched:false,reason:'이 지시의 결정을 이미 기록했습니다.',guidance:'Continue the work or give the final answer.'});
  if(state.rounds.length>=maxRounds)return output({dispatched:false,reason:`이 지시의 협의는 ${maxRounds}회까지입니다.`,guidance:'Decide with the opinions you already have and call conclude_consultation.'});
  const agenda=text(args.agenda);if(!agenda)throw Error('협의 안건(agenda)이 필요합니다.');
  collecting=true;const round=state.rounds.length+1;
  try{
   // 안건과 목적은 지시마다 한 번 정한다. 연결 문제로 다시 고르는 동안에는 되풀이해 보내지 않는다.
   if(!state.agenda){state.agenda=agenda;state.purpose=short(text(args.purpose)||agenda,160);send('agenda',{agenda,purpose:state.purpose});purpose(state.purpose);}
   const catalog=await request('team_models',{},signal);
   const director=getDirector(),seats=planSeats({director:director.provider,preset:getPreset(),requested:args.opinions,providers:catalog?.providers});
   const ready=[],unavailable=[];
   for(const seat of seats){
    const problem=seatProblem(seat,catalog);
    if(!problem){ready.push(seat);continue;}
    // 기본 자리의 모델이 연결되지 않았으면 그 자리만 비우고 남은 의견으로 진행한다.
    if(seat.source==='default'){unavailable.push({provider:seat.provider,reason:problem});continue;}
    // 사용자나 디렉터가 고른 모델이 연결되지 않았으면 일을 내보내기 전에 사유를 알리고 멈춘다.
    state.blocked=true;send('blocked',{round,reason:problem,seat:shown(seat)});
    return output({dispatched:false,round,reason:problem,chosenBy:seat.source,connected:catalog.providers.filter(provider=>provider.available).map(provider=>({provider:provider.id,defaultModel:provider.defaultModel})),guidance:'No worker was created. Tell the user the reason, then choose a connected model or omit opinions to use the default seats. This attempt did not use up a round.'});
   }
   if(!ready.length){state.blocked=true;send('blocked',{round,reason:'의견을 낼 수 있는 연결된 모델이 없습니다.',unavailable});return output({dispatched:false,round,reason:'의견을 낼 수 있는 연결된 모델이 없습니다.',unavailable,guidance:'State the reason to the user and decide on your own.'});}
   const record={round,agenda,seats:ready.map(shown),unavailable,opinions:[]};state.rounds.push(record);
   send('round_started',{round,agenda,seats:record.seats,unavailable});refreshStatus();
   let result;
   try{
    result=await request('delegate_tasks',{triad:{id:state.id,round},tasks:ready.map((seat,index)=>({provider:seat.provider,...(seat.model?{model:seat.model}:{}),...(seat.thinkingLevel?{thinkingLevel:seat.thinkingLevel}:{}),attention:seat.attention||'normal',readOnly:true,title:`의견 ${round}-${index+1} · ${short(agenda,48)}`,instruction:opinionInstruction({agenda,context:args.context,focus:seat.focus,previous:args.previous,round})}))},signal,
     // 의견을 모으는 동안의 진행 상황도 Pi에는 도구 결과 모양(content)으로 넘긴다. 값만 넘기면 Pi 터미널 화면이 그리다가 꺼진다.
     onUpdate&&(progress=>onUpdate(output(progress))));
   }catch(error){
    if(error?.name==='AbortError'||signal?.aborted){record.status='cancelled';send('round_cancelled',{round});throw error;}
    // 422: 서버가 워커를 만들기 전에 거절했다. 아무것도 내보내지 않았으므로 차수를 쓰지 않는다.
    if(error?.status===422){state.rounds.pop();state.blocked=true;send('blocked',{round,reason:error.message});return output({dispatched:false,round,reason:error.message,guidance:'No worker was created. Tell the user the reason, then choose a connected model or omit opinions to use the default seats. This attempt did not use up a round.'});}
    // 그 밖의 실패는 전달 결과를 알 수 없다. 같은 차수를 다시 보내지 않는다.
    record.status='unknown';send('round_failed',{round,error:error.message});
    return output({dispatched:'unknown',round,reason:error.message,roundsLeft:maxRounds-state.rounds.length,guidance:'The outcome of this round is unknown. Do not resend it. Check team_status, use only opinions you can confirm, and state the limitation in your answer.'});
   }
   const tasks=Array.isArray(result?.tasks)?result.tasks:[];
   // 이벤트와 결과에는 요청한 값이 아니라 워커가 실제로 쓴 모델과 추론 수준을 적는다.
   record.opinions=tasks.map((task,index)=>({taskId:task.id,seat:index+1,provider:task.provider,model:task.model??null,thinkingLevel:task.thinkingLevel??null,attention:task.attention||'normal',status:task.status,error:task.error||null}));
   record.status='finished';
   const failed=record.opinions.filter(opinion=>opinion.status!=='completed'),roundsLeft=maxRounds-state.rounds.length;
   send('round_finished',{round,opinions:record.opinions,failed:failed.length,unavailable});
   const guidance=[
    failed.length||unavailable.length?'Some opinions are missing: state which model failed or was unavailable and why, and proceed with the remaining opinions.':'',
    !failed.length&&!unavailable.length?'Compare the two opinions and name the points where they disagree.':'',
    roundsLeft>0?'Ask once more only if a material disagreement or gap remains; you may choose different models or reasoning levels for that round.':'No further rounds are available for this instruction.',
    'Then call conclude_consultation with your decision and continue the work or give the final answer.',
   ].filter(Boolean).join(' ');
   return output({dispatched:true,round,roundsLeft,agenda,opinions:tasks.map((task,index)=>({seat:index+1,provider:task.provider,model:task.model??null,thinkingLevel:task.thinkingLevel??null,status:task.status,opinion:task.output||'',error:task.error||null})),unavailable,guidance});
  }finally{collecting=false;refreshStatus();}
 }

 async function conclude(args={}){
  if(!state)return output({recorded:false,reason:'협의가 꺼져 있습니다.'});
  if(state.decided)return output({recorded:false,reason:'이 지시의 결정을 이미 기록했습니다.'});
  if(collecting)return output({recorded:false,reason:'의견을 모으는 중입니다. 결과를 받은 뒤 결정하세요.'});
  const decision=text(args.decision);if(!decision)throw Error('결정 내용(decision)이 필요합니다.');
  state.decided=true;
  send('decided',{decision,basis:text(args.basis),rounds:state.rounds.length,...tally()});
  return output({recorded:true,guidance:'Continue the work or give the final answer. Report which models contributed and any that failed or were unavailable.'});
 }

 // 디렉터가 의견을 한 번도 모으지 않고 끝내려 하면 한 번만 이어서 협의하게 한다.
 function beforeSettle(event={}){
  if(!state||reminded||collecting||state.rounds.length||state.blocked||state.decided)return undefined;
  if(event.outcome&&event.outcome!=='completed')return undefined;
  reminded=true;send('reminded');
  return {continue:true,entries:[{type:'custom_message',customType:'ade_triad',content:TRIAD_REMINDER,display:false}]};
 }

 // 실행이 끝났을 때 부른다. 결정을 따로 기록하지 않았으면 최종 답의 앞부분을 결정으로 남긴다.
 function runSettled({aborted=false,error,text:answer=''}={}){
  if(!state)return;
  if(!aborted&&!error&&state.rounds.length&&!state.decided){state.decided=true;send('decided',{implicit:true,decision:short(answer,300),basis:'',rounds:state.rounds.length,...tally()});}
  send(aborted?'cancelled':error?'failed':'finished',{consulted:state.rounds.some(round=>round.opinions.length>0),rounds:state.rounds.length,decided:state.decided,...tally(),...(error?{error:String(error)}:{})});
  state=null;collecting=false;refreshStatus();
 }

 const seat={type:'object',properties:{provider:providerSchema(),model:{type:'string',minLength:1,description:'Connected model id of this provider. Omit for the provider default.'},thinkingLevel:{type:'string',enum:THINKING_LEVELS,description:'Reasoning level. Omit for medium.'},attention:{type:'string',enum:ATTENTION_LEVELS,description:'How closely the user should watch this opinion in ADE. Omit for normal.'},focus:{type:'string',description:'An angle this adviser should concentrate on.'}},required:['provider'],additionalProperties:false};
 const tools=[
  {name:'consult_models',label:'consult_models',description:`Consultation: ask two other models for independent opinions on an agenda and wait for both. Returns each opinion with the model and reasoning level actually used, plus any that failed or were unavailable. At most ${maxRounds} rounds per user instruction; the advisers only read, they do not edit files.`,parameters:{type:'object',properties:{
   agenda:{type:'string',minLength:1,description:'The question to decide, with the options or constraints that matter.'},
   purpose:{type:'string',description:'One sentence stating the purpose of the current user instruction. Shown in ADE.'},
   context:{type:'string',description:'Facts, file paths or findings the advisers need. They cannot see your conversation.'},
   previous:{type:'string',description:'Second round only: the positions so far and the open point to resolve.'},
   opinions:{type:'array',maxItems:SEAT_COUNT,items:seat,description:'Optional. One entry per seat to choose its provider, model and reasoning level. Omit to use the default two models.'},
  },required:['agenda'],additionalProperties:false},execute:(_id,args,signal,onUpdate)=>consult(args,signal,onUpdate)},
  {name:'conclude_consultation',label:'conclude_consultation',description:'Record your decision after weighing the opinions. Call once per user instruction, before continuing the work or giving the final answer.',parameters:{type:'object',properties:{decision:{type:'string',minLength:1,description:'What you decided, in one or two sentences.'},basis:{type:'string',description:'Which opinions you followed or overruled, and why.'}},required:['decision'],additionalProperties:false},execute:(_id,args)=>conclude(args)},
 ];
 return {tools,runStarted,runSettled,beforeSettle,refreshStatus,get collecting(){return collecting;},get active(){return !!state;},get state(){return state?structuredClone(state):null;}};
}

// ── 설정: 켜짐 상태와 자리별 모델 ─────────────────────────────────────────────

const knownProvider=id=>typeof id==='string'&&(providerIds().length?providerIds().includes(id):/^[a-zA-Z0-9_-]{1,40}$/.test(id));
const seatOf=value=>!value||!knownProvider(value.provider)?null:{provider:value.provider,...(text(value.model)?{model:value.model.trim()}:{}),...(THINKING_LEVELS.includes(value.thinkingLevel)?{thinkingLevel:value.thinkingLevel}:{})};
export function normalizeTriadSettings(value){
 return {mode:TRIAD_MODES.includes(value?.mode)?value.mode:'off',seats:Array.from({length:SEAT_COUNT},(_,index)=>seatOf(value?.seats?.[index]))};
}
export const triadFile=runtimeDir=>path.join(runtimeDir,TRIAD_FILE);
export function readTriadFile(file){try{return normalizeTriadSettings(JSON.parse(fs.readFileSync(file,'utf8')));}catch{return null;}}
export function writeTriadFile(file,settings){
 fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';
 fs.writeFileSync(temp,JSON.stringify({...normalizeTriadSettings(settings),updatedAt:new Date().toISOString()},null,2));fs.renameSync(temp,file);
}
/** Pi 콘솔 상태 줄의 문구. 사용자가 모델을 정해 둔 동안에만 한 마디를 덧붙인다. */
export function triadStatusLabel({mode,seats=[]}={}){
 if(mode!=='on'&&mode!=='once')return TRIAD_STATUS_OFF;
 return (mode==='on'?TRIAD_STATUS_ON:TRIAD_STATUS_ONCE)+(seats.some(Boolean)?' · 모델 지정':'');
}
export function seatLabel(seat,catalog){
 if(!seat)return SEAT_AUTO;const group=catalog?.providers?.find(provider=>provider.id===seat.provider);
 return [group?.label||seat.provider.toUpperCase(),seat.model||group?.defaultModel||'기본 모델',seat.thinkingLevel||'medium'].join(' · ');
}
const modeMessage=settings=>triadStatusLabel(settings)+(settings.mode==='on'?' · 다음 지시부터 두 모델의 의견을 받습니다':settings.mode==='once'?' · 그 뒤에는 꺼집니다':' · 다음 지시부터 디렉터 혼자 처리합니다');
const MODE_USAGE='/triad, /triad on, /triad off, /triad once, /triad models 중에서 입력하세요.';

/**
 * 고르는 순서: 이번에 Pi를 열며 정한 값(initial), 이어 여는 세션에 남은 기록, 같은 Pi 창의 앞 세션 값(fallback),
 * 설정 파일, 기본값(꺼짐). 바꾸면 설정 파일과 세션 기록에 함께 남겨 /resume과 Pi 재시작 뒤에도 유지한다.
 */
export function createTriadSettings({file,initial,fallback,sessionEntries=()=>[],appendEntry=()=>{},onChange=()=>{},onError=()=>{}}={}){
 const entries=()=>{try{return sessionEntries()||[];}catch{return [];}};
 const fromSession=()=>{const list=entries();for(let index=list.length-1;index>=0;index--){const entry=list[index];if(entry?.type==='custom'&&entry.customType===TRIAD_ENTRY)return normalizeTriadSettings(entry.data);}return null;};
 const saved=fromSession(),stored=file?readTriadFile(file):null,base=saved??(fallback?normalizeTriadSettings(fallback):null)??stored??normalizeTriadSettings();
 let current=TRIAD_MODES.includes(initial)?{...base,mode:initial}:base,recorded=saved?JSON.stringify(saved):null;
 const source=TRIAD_MODES.includes(initial)?'launch':saved?'session':fallback?'previous':stored?'file':'default';
 const snapshot=()=>structuredClone(current);
 // 세션 파일에는 값이 바뀌었을 때만 적는다. 기본값뿐인 세션에는 아무것도 남기지 않는다.
 const remember=()=>{const value=JSON.stringify(current);if(value===recorded)return false;if(recorded===null&&current.mode==='off'&&!current.seats.some(Boolean))return false;try{appendEntry(TRIAD_ENTRY,snapshot());recorded=value;return true;}catch(error){onError(error);return false;}};
 const commit=next=>{current=normalizeTriadSettings(next);if(file)try{writeTriadFile(file,current);}catch(error){onError(error);}
  // 아직 대화가 없는 세션에는 지시가 시작될 때 적는다. 빈 세션 파일을 만들지 않기 위해서다.
  if(entries().length)remember();onChange(snapshot());for(const listener of [...listeners])try{listener(snapshot());}catch(error){onError(error);}return snapshot();};
 const listeners=new Set();
 return {source,snapshot,remember,subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},get mode(){return current.mode;},get seats(){return current.seats.map(seat=>seat?{...seat}:null);},
  setMode(mode){if(!TRIAD_MODES.includes(mode))throw RangeError(MODE_USAGE);return commit({...current,mode});},
  setSeat(index,seat){if(!Number.isInteger(index)||index<0||index>=SEAT_COUNT)throw RangeError(`자리는 1부터 ${SEAT_COUNT}까지입니다.`);const value=seat?seatOf(seat):null;if(seat&&!value)throw RangeError('고를 수 없는 모델입니다.');const seats=current.seats.slice();seats[index]=value;return commit({...current,seats});},
  resetSeats(){return commit({...current,seats:[]});},
 };
}

/** 진행기와 설정을 Pi 세션의 실행에 묶는다. 켜짐 여부는 지시가 시작될 때 정하고 그 지시가 끝날 때까지 바꾸지 않는다. */
export function bindTriadSession({pi,triad,settings,capable=true,onMode=()=>{}}){
 const names=triad.tools.map(tool=>tool.name);let once=false,running=false;
 // 켜짐 상태가 정해지거나 바뀔 때마다 알린다. ADE 머리말이 이 값을 보여 준다.
 const report=()=>{try{onMode(settings.snapshot());}catch{}};
 // 협의가 꺼진 지시에는 협의 도구를 모델에 알리지 않는다. 도구 목록은 지시가 도는 동안에는 바꾸지 않는다:
 // 설정이 바뀐 때(쉬는 중)와 지시가 끝난 때에 맞춘다.
 const syncTools=()=>{try{const active=pi.getActiveTools(),enabled=capable&&settings.mode!=='off';if(enabled&&!names.every(name=>active.includes(name)))pi.setActiveTools([...new Set([...active,...names])]);else if(!enabled&&names.some(name=>active.includes(name)))pi.setActiveTools(active.filter(name=>!names.includes(name)));}catch{}};
 settings.subscribe?.(()=>{if(!running)syncTools();triad.refreshStatus();report();});
 return {syncTools,
  sessionStarted(){syncTools();triad.refreshStatus();report();},
  runStarted(run){running=true;triad.runStarted(run);once=triad.active&&settings.mode==='once';if(capable)settings.remember();},
  // "다음 지시만 협의"는 그 지시가 끝나면 꺼진다. 도중에 사용자가 바꿨으면 바꾼 값을 둔다.
  runSettled(result){triad.runSettled(result);running=false;if(once&&settings.mode==='once')settings.setMode('off');once=false;syncTools();triad.refreshStatus();},
 };
}

function parseSeat(value,catalog){
 const [key,level]=value.split(':'),[head,...tail]=key.split('/'),named=catalog.providers.find(provider=>provider.id===head.toLowerCase());
 let group=named,model=tail.join('/');
 if(!group){const owners=catalog.providers.filter(provider=>provider.models?.some(item=>item.id===key));if(owners.length!==1)throw RangeError(`연결된 모델 목록에 없습니다: ${value}`);group=owners[0];model=key;}
 if(!group.available)throw RangeError(`${group.label||group.id} 연결이 확인되지 않았습니다${group.reason?' · '+group.reason:''}`);
 const entry=group.models?.find(item=>item.id===(model||group.defaultModel));
 if(!entry)throw RangeError(`${group.label||group.id}에 연결된 모델이 아닙니다: ${model||group.defaultModel}`);
 if(level&&entry.thinkingLevels?.length&&!entry.thinkingLevels.includes(level))throw RangeError(`${entry.id}의 추론 수준: ${entry.thinkingLevels.join(', ')}`);
 if(level&&!THINKING_LEVELS.includes(level))throw RangeError('추론 수준은 '+THINKING_LEVELS.join(', ')+' 중 하나입니다.');
 return {seat:{provider:group.id,model:entry.id,...(level?{thinkingLevel:level}:{})},entry};
}

/**
 * /triad: 인자 없이 켜짐과 꺼짐을 바로 바꾼다. on, off, once는 그 상태로 정한다.
 * /triad models: 의견을 낼 두 자리의 모델과 추론 수준을 고른다. 목록은 연결이 확인된 모델뿐이다.
 */
export function installTriadCommand(pi,{settings,loadCatalog,isBusy=()=>false,onChange=()=>{},capable=true}){
 const choices=[{value:'on',label:'on · 이후 지시를 협의로 처리'},{value:'off',label:'off · 디렉터 혼자 처리'},{value:'once',label:'once · 다음 지시 한 번만 협의'},{value:'models',label:'models · 의견을 낼 모델과 추론 수준 고르기'}];
 const RESET='두 자리 모두 '+SEAT_AUTO,MODELS_USAGE='/triad models, /triad models 1 gemini/모델:추론수준, /triad models 2 auto, /triad models reset 형식으로 입력하세요.';
 async function chooseModels(rest,ctx,notify){
  const catalog=await loadCatalog(),groups=catalog.providers.filter(provider=>provider.available&&provider.models?.length);
  const applied=()=>' · 다음 의견 수집부터 적용'+(settings.mode==='off'?' · 지금은 '+TRIAD_STATUS_OFF:'');
  const reset=()=>{settings.resetSeats();onChange();notify(RESET+applied());};
  if(rest[0]==='reset'||rest[0]==='auto'){if(rest.length>1){notify(MODELS_USAGE,'warning');return;}reset();return;}
  let index;
  if(rest[0]){if(!/^\d+$/.test(rest[0])||Number(rest[0])<1||Number(rest[0])>SEAT_COUNT||rest.length>2){notify(MODELS_USAGE,'warning');return;}index=Number(rest[0])-1;}
  else{const options=[...settings.seats.map((seat,i)=>`자리 ${i+1} · ${seatLabel(seat,catalog)}`),RESET],choice=await ctx.ui.select('의견을 낼 모델 · 바꿀 자리',options);if(choice===undefined)return;if(choice===RESET){reset();return;}index=options.indexOf(choice);}
  let seat,entry;
  if(rest[1]){if(['auto','director','디렉터'].includes(rest[1].toLowerCase()))seat=null;else({seat,entry}=parseSeat(rest[1],catalog));}
  else{
   if(!groups.length){notify('연결이 확인된 모델이 없습니다. 공급자 로그인을 확인하세요.','warning');return;}
   const table=new Map(groups.flatMap(group=>group.models.map(model=>[`${group.label||group.id} · ${model.id}`,{group,model}]))),choice=await ctx.ui.select(`자리 ${index+1} · 모델`,[SEAT_AUTO,...table.keys()]);
   if(choice===undefined)return;if(choice===SEAT_AUTO)seat=null;else{const picked=table.get(choice);seat={provider:picked.group.id,model:picked.model.id};entry=picked.model;}
  }
  if(seat&&!seat.thinkingLevel){const levels=entry?.thinkingLevels?.length?entry.thinkingLevels:['medium'];
   if(levels.length===1)seat.thinkingLevel=levels[0];
   else{const choice=await ctx.ui.select(`자리 ${index+1} · ${seat.model} · 추론 수준`,levels);if(choice===undefined)return;seat.thinkingLevel=choice;}}
  settings.setSeat(index,seat);onChange();notify(`자리 ${index+1}: ${seatLabel(seat,catalog)}`+applied());
 }
 pi.registerCommand('triad',{
  description:'협의 켜기·끄기 (on, off, once), 의견을 낼 모델 고르기 (models)',
  getArgumentCompletions:prefix=>{const typed=String(prefix||'').trim();return /\s/.test(typed)?null:choices.filter(choice=>choice.value.startsWith(typed));},
  handler:async(args,ctx)=>{
   const notify=(message,level='info')=>ctx?.ui?.notify?.(message,level);
   try{
    if(!capable){notify('연결된 ADE 서버가 협의를 받지 않습니다. ADE 서버를 다시 시작한 뒤 Pi를 다시 여세요.','warning');return;}
    const [head='',...rest]=String(args||'').trim().split(/\s+/).filter(Boolean);
    if(head==='models'){await chooseModels(rest,ctx,notify);return;}
    if(rest.length||(head&&!TRIAD_MODES.includes(head))){notify(MODE_USAGE,'warning');return;}
    // 인자가 없으면 고르는 단계 없이 바로 바꾼다.
    settings.setMode(head||(settings.mode==='off'?'on':'off'));onChange();
    notify(modeMessage(settings)+(isBusy()?' · 지금 진행 중인 지시에는 적용되지 않습니다':''));
   }catch(error){notify(error instanceof RangeError?error.message:'협의 설정을 바꾸지 못했습니다: '+error.message,error instanceof RangeError?'warning':'error');}
  },
 });
}

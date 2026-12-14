import crypto from 'node:crypto';
import {configuredConnections} from './connections.mjs';

// 주목도와 추론 수준의 값. Pi 도구, ADE 서버의 작업 분배, 협의 진행기가 함께 쓴다.
export const ATTENTION_LEVELS=['high','normal','low'];
export const THINKING_LEVELS=['off','minimal','low','medium','high','xhigh','max'];
// 설정에 연결 목록이 있으면 도구 설명에 그 id를 적는다. 없으면(Pi가 찾은 연결을 쓸 때) 부를 때 서버가 가린다.
export const providerIds=()=>configuredConnections().map(connection=>connection.id);
export const providerSchema=()=>{const ids=providerIds();return ids.length?{type:'string',enum:ids}:{type:'string',minLength:1};};

const output=value=>({content:[{type:'text',text:JSON.stringify(value)}],details:value});
const aborted=()=>Object.assign(new Error('Team request cancelled'),{name:'AbortError'});

export function createTeamTools({role,send}){
 const pending=new Map();
 function request(name,args,signal,onUpdate){
  if(signal?.aborted)return Promise.reject(aborted());
  const id=crypto.randomUUID();
  return new Promise((resolve,reject)=>{
   const cleanup=()=>{pending.delete(id);signal?.removeEventListener('abort',cancel);};
   const cancel=()=>{cleanup();send({type:'team_request_cancel',id});reject(aborted());};
   pending.set(id,{resolve:value=>{cleanup();resolve(output(value));},reject:error=>{cleanup();reject(error);},progress:value=>onUpdate?.(output(value)),cancel});
   signal?.addEventListener('abort',cancel,{once:true});
   try{send({type:'team_request',id,name,args});}catch(error){cleanup();reject(error);}
  });
 }
 const task={type:'object',properties:{
  provider:providerSchema(),instruction:{type:'string',minLength:1},title:{type:'string',description:'Short statement of what this task is for. Shown in ADE as the purpose of the task.'},workerId:{type:'string'},files:{type:'array',items:{type:'string'}},
  model:{type:'string',minLength:1,description:'Connected model id of this provider. Omit for the provider default; on the default worker connection that is the model configured for it.'},
  thinkingLevel:{type:'string',enum:THINKING_LEVELS,description:'Reasoning level for this task. Omit for medium; a task that runs the configured default worker model runs at the level configured for it.'},
  attention:{type:'string',enum:ATTENTION_LEVELS,description:'How closely the user should watch this task in ADE. Omit for normal.'},
  readOnly:{type:'boolean',description:'Isolate this task on a read-only worker (removes write, edit, terminal, browser, computer, MCP and peer messaging tools on Pi/Claude CLI; uses plan mode and default-deny permission checks on AGY ACP). Set true for reviews, audits and read-only research.'},
 },required:['provider','instruction'],additionalProperties:false};
 const tools=role==='main'?[
  {name:'delegate_tasks',label:'delegate_tasks',description:'Start a batch of project tasks in parallel and wait for every task to finish. Each task may set its model, reasoning level and attention. Returns full worker outputs and statuses automatically.',parameters:{type:'object',properties:{tasks:{type:'array',minItems:1,items:task},purpose:{type:'string',description:'One sentence stating the purpose of the current user instruction. Shown in ADE.'}},required:['tasks'],additionalProperties:false},execute:(_id,args,signal,onUpdate)=>request('delegate_tasks',args,signal,onUpdate)},
  {name:'team_status',label:'team_status',description:'Get compact task status without repeating previous outputs. Use taskIds with includeOutput to retrieve specific full results.',parameters:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:100},before:{type:'string'},taskIds:{type:'array',maxItems:20,items:{type:'string'}},includeOutput:{type:'boolean'}},additionalProperties:false},execute:(_id,args,signal,onUpdate)=>request('team_status',args,signal,onUpdate)},
  {name:'set_task_attention',label:'set_task_attention',description:'Change how closely the user should watch a delegated task that is still running (high, normal or low). ADE resizes the task accordingly.',parameters:{type:'object',properties:{taskId:{type:'string',minLength:1},attention:{type:'string',enum:ATTENTION_LEVELS}},required:['taskId','attention'],additionalProperties:false},execute:(_id,args,signal)=>request('set_task_attention',args,signal)},
 ]:[];
 tools.handleMessage=message=>{const entry=pending.get(message.id);if(!entry)return false;if(message.type==='team_progress'){entry.progress(message.result);return true;}if(message.type==='team_response'){message.error?entry.reject(Object.assign(new Error(message.error),message.status?{status:message.status}:{})):entry.resolve(message.result);return true;}return false;};
 // 같은 연결로 팀 요청을 보내고 도구 출력 포장 없이 값만 돌려준다. 협의 진행기가 쓴다.
 tools.request=(name,args,signal,onUpdate)=>request(name,args,signal,onUpdate&&(update=>onUpdate(update.details))).then(result=>result.details);
 tools.dispose=()=>{for(const entry of [...pending.values()])entry.cancel();};
 return tools;
}

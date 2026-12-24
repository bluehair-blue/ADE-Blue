import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const execute=promisify(execFile);
const powershell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(id);
const validResumeKey=key=>typeof key==='string'&&/^[a-f0-9]{64}$/.test(key);
const publicKeys=['id','label','layout','projectId','resumeKey','freshConsole','provider','model','thinkingLevel','status','createdAt','updatedAt','monitorUrl','workerId','error','awaitingNewInstruction','placement','placementReason'];
async function read(file){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
let processSnapshot=null, snapshotExpires=0, snapshotTakenAt=0;
function invalidateProcessSnapshot(){processSnapshot=null;snapshotExpires=0;snapshotTakenAt=0;}
async function alive(record){
 if(!Number.isInteger(record.pid)||record.pid<1||!record.startedAt)return false;
 const startedMs=Date.parse(record.startedAt);
 const newerThanSnapshot=Number.isFinite(startedMs)&&startedMs>snapshotTakenAt;
 if(!processSnapshot||Date.now()>=snapshotExpires||newerThanSnapshot){
  const now=Date.now();
  snapshotTakenAt=now;
  snapshotExpires=now+3000;
  processSnapshot=execute(powershell,['-NoProfile','-Command',"@(Get-Process -Name powershell,pwsh,node -ErrorAction SilentlyContinue | ForEach-Object { try { @{pid=$_.Id;startedAt=$_.StartTime.ToUniversalTime().ToString('o')} } catch {} }) | ConvertTo-Json -Compress"],{windowsHide:true}).then(({stdout})=>{const rows=JSON.parse(stdout||'[]');return new Map((Array.isArray(rows)?rows:[rows]).map(r=>[r.pid,r.startedAt]));}).catch(()=>new Map());
 }
 return (await processSnapshot).get(record.pid)===record.startedAt;
}
export class PiSurfaces {
 constructor({runtime,appRoot,server,node=process.execPath,launch,isAlive=alive}){Object.assign(this,{runtime,appRoot,server,node,isAlive});this.launch=launch|| (async ({action,args})=>{
  const {stdout}=await execute(powershell,args,{windowsHide:true,timeout:45000,maxBuffer:1024*1024});
  // 창은 앞으로 왔는데 출력만 읽지 못한 것이면 실패로 바꾸지 않는다. focused를 모르는 채로 돌려준다.
  if(action==='focus')try{return JSON.parse(stdout);}catch{}
 });}
 file(id){return id==='main'?path.join(this.runtime,'pi-surface.json'):path.join(this.runtime,'pi-surfaces',id+'.json');}
 async view(record,id=record.id){
  const out={id};for(const key of publicKeys)if(record[key]!==undefined)out[key]=record[key];
  const live=await this.isAlive(record);out.alive=live;
  if(record.pid&&!live)out.status='closed';
  else if(['starting','launching'].includes(record.status))out.status='launching';
  else if(['awaiting_instruction','routing','awaiting_project'].includes(record.status))out.status='awaiting';
  else if(!['ready','closed','error','awaiting'].includes(record.status))out.status=live?'awaiting':'launching';
  out.legacy=id==='main';out.focusScope='window';return out;
 }
 async list(){
  const result=[];const legacy=await read(this.file('main'));if(legacy)result.push(await this.view(legacy,'main'));
  const dir=path.join(this.runtime,'pi-surfaces');const files=await fs.readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  for(const name of files.sort())if(/^[a-zA-Z0-9_-]{1,64}\.json$/.test(name)){const record=await read(path.join(dir,name));if(record)result.push(await this.view(record,name.slice(0,-5)));}
  return result;
 }
 args(record,action){
  const server=typeof this.server==='function'?this.server():this.server;
  const args=['-NoLogo','-NoProfile','-File',path.join(this.appRoot,'scripts','Start-PiSurface.ps1'),'-AppRoot',this.appRoot,'-Runtime',this.runtime,'-Server',server,'-Node',this.node];
  if(record.id!=='main')args.push('-SurfaceId',record.id);
  if(action==='focus')args.push('-Focus');
  else {args.push('-Layout',record.layout,'-LaunchToken',record.launchToken);for(const [key,flag] of [['projectId','Project'],['resumeKey','ResumeKey'],['provider','Provider'],['model','Model'],['thinkingLevel','Thinking'],['label','Label'],['callerSurfaceId','CallerSurfaceId']])if(record[key])args.push('-'+flag,record[key]);}
  return args;
 }
 async create(spec={}){
  if(!validId(spec.id)||spec.id==='main')throw Error('Invalid surface ID (main is reserved).');
  if(!['right','down','tab'].includes(spec.layout))throw Error('Layout must be right, down, or tab.');
  if(spec.projectId!==undefined&&!validId(spec.projectId))throw Error('Invalid project ID.');
  if(spec.resumeKey!==undefined&&!validResumeKey(spec.resumeKey))throw Error('Invalid resume key.');
  if(spec.callerSurfaceId!==undefined&&!validId(spec.callerSurfaceId))throw Error('Invalid caller surface ID.');
  if(spec.provider!==undefined&&!/^[a-zA-Z0-9_-]{1,40}$/.test(String(spec.provider)))throw Error('Invalid provider.');
  if(spec.thinkingLevel!==undefined&&!['off','minimal','low','medium','high','xhigh','max'].includes(spec.thinkingLevel))throw Error('Invalid thinking level.');
  for(const key of ['label','model'])if(spec[key]!==undefined&&(typeof spec[key]!=='string'||!spec[key].length||spec[key].length>160||/[\x00-\x1f";`]/.test(spec[key])||spec[key].startsWith('-')))throw Error('Invalid '+key+'.');
  const file=this.file(spec.id);await fs.mkdir(path.dirname(file),{recursive:true});
  const record={id:spec.id,layout:spec.layout,status:'launching',createdAt:new Date().toISOString(),launchToken:randomUUID(),...(spec.resumeKey?{freshConsole:false}:{})};
  for(const key of ['projectId','resumeKey','provider','model','thinkingLevel','label'])if(spec[key]!==undefined)record[key]=spec[key];
  try{await fs.writeFile(file,JSON.stringify(record),{flag:'wx'});}catch(e){if(e.code==='EEXIST'){// Another request owns this receipt; never replay a launch.
   let existing;for(let attempt=0;attempt<5;attempt++){try{existing=await read(file);break;}catch(error){if(!(error instanceof SyntaxError))throw error;await new Promise(resolve=>setTimeout(resolve,10));}}if(!existing)throw Error('Surface launch receipt is not readable; inspect the existing launch before retrying.');return this.view(existing);
  }throw e;}
  // Keep the receipt even when the outcome is unknown. A new ID is an explicit new launch.
  try{await this.launch({action:'create',args:this.args({...record,callerSurfaceId:spec.callerSurfaceId},'create'),record:{...record}});}catch(error){const latest=await read(file);if(latest?.status==='launching'&&!latest.pid){latest.status='error';latest.error='Launch was not confirmed. Inspect the terminal before creating another surface.';await fs.writeFile(file,JSON.stringify(latest));}}finally{invalidateProcessSnapshot();}
  return this.view(await read(file));
 }
 async focus(id){
  if(!validId(id))throw Error('Invalid surface ID.');const record=await read(this.file(id));if(!record)throw Error('Surface not found.');
  if(!(await this.isAlive(record)))throw Error('Surface is closed or launch is unconfirmed. Create a new surface explicitly to reopen.');
  const result=await this.launch({action:'focus',args:this.args({...record,id},'focus'),record:{...record,id}});
  return {...await this.view(record,id),...(typeof result?.focused==='boolean'?{focused:result.focused}:{})};
 }
}

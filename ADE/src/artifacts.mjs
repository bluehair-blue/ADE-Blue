import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {createPreviewServer,previewTypes} from './platform/preview-server.mjs';
import {inside,resolveInside} from './library.mjs';
import {localFileReference} from './pi-file-links.mjs';
// 글로 읽을 수 있는 소스·설정 파일. 화면이 원문 그대로 보여 준다.
const textFiles='txt|md|json|jsonl|csv|log|ya?ml|toml|ini|xml|js|mjs|cjs|ts|mts|cts|tsx|jsx|css|scss|vue|svelte|py|ps1|psm1|sh|bat|cmd|sql|rs|go|java|kt|cs|c|h|cpp|hpp|rb|php|lua|swift|diff|patch';
export const supported=new RegExp(`\\.(?:html?|png|jpe?g|gif|webp|svg|avif|pdf|mp4|webm|mp3|wav|${textFiles})$`,'i');
export const hidden=/(^|[\\/])(?:node_modules|\.git|\.env(?:\.[^\\/]*)?|\.agents|\.codex|\.claude|\.pi|credentials?|secrets?|auth\.json)([\\/]|$)/i;
export const isHiddenPath=rel=>hidden.test(String(rel??''));
export const isSupportedPreviewFile=file=>supported.test(String(file??''));
function artifactKey(projectId,relative){
 return projectId+'\0'+path.normalize(relative).toLowerCase();
}
export class Artifacts{
 // settle: 열어 둔 파일의 저장 한 번이 끝나기를 기다리는 시간(밀리초).
 constructor({library,store,settle=100}){this.library=library;this.store=store;this.settle=settle;this.opened=null;this.preview=null;}
 async initialize(){this.preview=await createPreviewServer({debug:this.store.debug});this.visualTypes=previewTypes;Object.assign(this.visualTypes,{'.avif':'image/avif','.mp3':'audio/mpeg','.wav':'audio/wav'});}
 restore(){
  // Earlier versions hashed the absolute path, so a moved project could have two IDs for one file.
  const byPath=new Map();
  for(const entry of this.store.state.artifacts){
   const key=artifactKey(entry.projectId,entry.path);
   const first=byPath.get(key);
   if(!first){byPath.set(key,entry);continue;}
   first.aliases=[...new Set([...(first.aliases||[]),entry.id,...(entry.aliases||[])])].filter(id=>id!==first.id);
   first.workerId??=entry.workerId;
   first.runId??=entry.runId;
  }
  if(byPath.size!==this.store.state.artifacts.length){
   this.store.state.artifacts=[...byPath.values()];
   this.store.save();
  }
  for(const entry of byPath.values()){
   delete entry.previewUrl;
   try{this.register(entry.projectId,entry.path,entry.workerId,entry.runId,{restoring:true});}catch{ /* A saved file may have been moved or removed. */ }
  }
 }
 // restoring: 서버를 켤 때 저장된 결과물을 되살린다. 미리보기 주소를 새로 받고 바뀐 크기·버전은 저장하되, 결과물 이벤트는 내지 않고 updatedAt은 저장된 값을 둔다.
 register(projectId,relative,workerId,runId,{restoring=false}={}){const started=performance.now();const p=this.library.get(projectId);const file=resolveInside(p.path,relative);const rel=path.relative(p.path,file);if(hidden.test(rel)||!supported.test(file)||!fs.existsSync(file)||!fs.statSync(file).isFile())return null;const key=artifactKey(projectId,rel);
 const old=this.store.state.artifacts.find(entry=>artifactKey(entry.projectId,entry.path)===key);
 const stat=fs.statSync(file),id=old?.id??crypto.createHash('sha256').update(projectId+'\0'+file.toLowerCase()).digest('hex').slice(0,24);const ext=path.extname(file).toLowerCase();const kind=/\.(png|jpe?g|gif|webp|svg|avif)$/.test(ext)?'image':/\.html?$/.test(ext)?'program':ext==='.pdf'?'pdf':/\.(mp4|webm)$/.test(ext)?'video':/\.(mp3|wav)$/.test(ext)?'audio':'text';const previewUrl=kind!=='text'&&this.visualTypes?.[ext]?(old?.previewUrl||this.preview.publish(file,[p.path]).url):undefined;
 const a={id,projectId,workerId:workerId||old?.workerId,runId:runId||old?.runId,path:rel,name:path.basename(file),kind,size:stat.size,version:stat.mtimeMs,url:previewUrl||'/api/artifacts/'+id,previewUrl,updatedAt:new Date().toISOString()};const changed=!old||old.version!==a.version||old.workerId!==a.workerId||old.runId!==a.runId;
 if(old&&(restoring||!changed))a.updatedAt=old.updatedAt??a.updatedAt;
 const mutate=()=>{if(old)Object.assign(old,a);else this.store.state.artifacts.push(a);if(changed){this.store.save({artifact:old||a});if(!restoring)this.store.event('artifact',{projectId,workerId:a.workerId,runId:a.runId,artifact:a});}};
 if(changed){this.store.debug?.write('preview.registered',{path:rel,kind,size:stat.size,durationMs:performance.now()-started},{context:{projectId,workerId:a.workerId,runId:a.runId,artifactId:id}});this.store.transaction?this.store.transaction(mutate):mutate();}
 else if(old)Object.assign(old,a);
 return a;}
 // 사용자가 화면에서 연 파일. 마지막으로 연 하나만 지켜보다가 밖에서 바뀌면 다시 등록해, 열려 있는 미리보기가 새 내용을 읽게 한다.
 open(projectId,relative){const a=this.register(projectId,relative);if(!a)return null;this.follow(projectId,a.path);return a;}
 // 응답이나 문서에 걸린 파일 링크를 연다. 주소는 projectId의 폴더(문서 속 링크면 그 문서 from이 있는 폴더)를 기준으로 풀고, 그 파일을 품은 프로젝트의 결과물로 연다.
 openLink(projectId,link,from){
  const project=this.library.get(projectId),base=from?path.dirname(resolveInside(project.path,from)):project.path;
  const file=typeof link==='string'?localFileReference(link,base)?.file:undefined;
  if(!file)throw new Error('파일을 가리키는 링크가 아닙니다.');
  const owner=this.library.list().filter(candidate=>inside(candidate.path,file)).sort((a,b)=>b.path.length-a.path.length)[0];
  if(!owner)throw new Error('등록된 프로젝트 폴더 밖의 파일입니다: '+file);
  const stat=fs.statSync(file,{throwIfNoEntry:false});
  if(!stat)throw new Error('파일이 없습니다: '+file);
  if(stat.isDirectory())throw new Error('폴더는 미리보기로 열 수 없습니다: '+file);
  return this.open(owner.id,path.relative(owner.path,file));
 }
 follow(projectId,relative){
  this.unfollow();const file=resolveInside(this.library.get(projectId).path,relative),name=path.basename(file).toLowerCase(),opened={};
  // 감시를 푼 뒤에 늦게 도착한 알림은 버린다. 지워진 파일은 register가 null을 돌려주고, 그사이 프로젝트가 빠졌으면 던진다.
  const again=()=>{if(this.opened!==opened)return;clearTimeout(opened.timer);opened.timer=setTimeout(()=>{try{this.register(projectId,relative);}catch{}},this.settle);};
  // 편집기는 임시 파일을 쓴 뒤 이름을 바꿔 저장하기도 해서 파일이 아니라 그 폴더를 지켜본다.
  try{opened.watcher=fs.watch(path.dirname(file),(_event,changed)=>{if(!changed||changed.toLowerCase()===name)again();});}
  catch(error){this.store.debug?.write('files.watch_error',{error},{level:'warn',context:{projectId}});return;}
  opened.watcher.on('error',()=>{if(this.opened===opened)this.unfollow();});this.opened=opened;
 }
 unfollow(){this.opened?.watcher.close();clearTimeout(this.opened?.timer);this.opened=null;}
 get(id){const a=this.store.state.artifacts.find(x=>x.id===id||x.aliases?.includes(id));if(!a)throw new Error('파일을 찾을 수 없습니다.');return {artifact:a,file:resolveInside(this.library.get(a.projectId).path,a.path)};}
 close(){this.unfollow();this.preview?.close();}
}

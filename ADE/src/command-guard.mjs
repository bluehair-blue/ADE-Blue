import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A railing against irreversible commands, not a sandbox: a false block costs more than a miss.
const RECYCLE_SCRIPT=path.resolve(import.meta.dirname,'../scripts/to-recycle-bin.ps1').replaceAll(path.sep,'/');
const UNRESOLVED_HINT=' 경로를 풀어서 쓰면 임시 폴더와 빌드 폴더는 통과합니다.';
const REWRITE_MESSAGES={
 '파일 삭제':`[차단: 파일 삭제] 파일은 휴지통으로 보냅니다. 이렇게 다시 실행하세요: pwsh -NoProfile -File "${RECYCLE_SCRIPT}" <경로…>`,
 '통째 스테이징':'[차단: 통째 스테이징] 스테이징할 파일을 하나씩 지정하세요: git add -- <경로…>',
};
const handoffMessage=(rule,targets)=>`[차단: ${rule}] 되돌릴 수 없는 명령이라 사용자가 직접 실행합니다. 이 명령을 코드 블록에 담아 실행 조건·확인 방법과 함께 사용자에게 건네고, 이 명령에 기대지 않는 나머지 작업을 이어가세요. 대상: ${targets}`;

const ALWAYS_REBUILDABLE=new Set(['node_modules','.next','.vite','.cache','__pycache__','.pytest_cache','coverage']);
// These names also hold real tools and sources, so they pass only where git ignores them.
const IGNORED_REBUILDABLE=new Set(['bin','obj','build','dist','target']);
const PREFIX_WORDS=new Set(['&','.','!','if','else','elseif','do','then','try','catch','finally','foreach','while','sudo','time','env','return']);
const OPTIONED_PREFIXES=new Set(['sudo','time','env']);
const TEMP_VARIABLE=/^(\$env:(temp|tmp)|\$\{env:(temp|tmp)\}|%(temp|tmp)%|\$tmpdir|\$\{tmpdir\})(?=[\\/]|$)/i;
const REGISTRY=/^(hklm:|hkcu:|registry::)/i;
const PS_MEMORY_DRIVE=/^(?:(?:microsoft\.powershell\.core\\)?(?:environment|variable|alias|function)::|(?:env|variable|alias|function):)/i;
const HISTORY='Git 이력 삭제',PUBLISH='외부 반영',FOLDER='폴더 삭제',FILE='파일 삭제',STAGE_ALL='통째 스테이징',SYSTEM='시스템 설정';

export function evaluate(command,{cwd=process.cwd(),isTemp=isTempPath,exists=fs.existsSync}={}){
 try{
  const hits=[];
  scan(String(command),{cwd:path.resolve(cwd),isTemp,exists},hits);
  return verdict(hits);
 }catch{return {decision:'allow'};}
}

export function isTempPath(target){
 const norm=p=>path.resolve(p).replace(/\\/g,'/').toLowerCase().replace(/\/+$/,'');
 const full=norm(target);
 if(`${full}/`.includes('/appdata/local/temp/'))return true;
 return [os.tmpdir(),process.env.TEMP,process.env.TMP,'/tmp'].filter(Boolean).map(norm).some(root=>full===root||full.startsWith(`${root}/`));
}

function verdict(hits){
 if(!hits.length)return {decision:'allow'};
 const groups=new Map();
 for(const h of hits){
  const group=groups.get(h.rule)??{decision:h.decision,targets:new Set(),unresolved:false};
  group.targets.add(h.target);
  group.unresolved||=h.unresolved;
  groups.set(h.rule,group);
 }
 const ordered=[...groups].sort(([,a],[,b])=>(a.decision==='handoff'?0:1)-(b.decision==='handoff'?0:1));
 const decision=ordered[0][1].decision;
 const lines=ordered.map(([rule,group])=>{
  const targets=[...group.targets].join(' | ');
  const line=group.decision==='handoff'?handoffMessage(rule,targets):`${REWRITE_MESSAGES[rule]} 대상: ${targets}`;
  return group.unresolved?line+UNRESOLVED_HINT:line;
 });
 return {decision,rule:ordered.filter(([,g])=>g.decision===decision).map(([rule])=>rule).join(', '),message:lines.join('\n')};
}

const hit=(hits,decision,rule,seg,unresolved=false)=>hits.push({decision,rule,target:seg.text,unresolved});

// ---------- tokenizer ----------

function tokenize(src){
 const items=[],heredocs=[];
 let i=0,word=null;
 const start=()=>(word??={type:'word',text:'',quoted:false,start:i});
 const end=()=>{if(word){word.end=i;items.push(word);word=null;}};
 const sep=(op,length=1)=>{end();items.push({type:'sep',op});i+=length;};
 const segmentHasWord=()=>{for(let k=items.length-1;k>=0&&items[k].type!=='sep';k--)if(items[k].type==='word')return true;return false;};
 const redirect=()=>{
  i+=src[i+1]===src[i]||src[i+1]==='|'?2:1;
  const fd=/^&(\d+|-)/.exec(src.slice(i));
  if(fd)i+=fd[0].length;
  items.push({type:'redir',complete:Boolean(fd)});
 };
 while(i<src.length){
  const c=src[i],n=src[i+1];
  if(c===' '||c==='\t'||c==='\r'){end();i++;continue;}
  if(c==='\n'){sep('\n');if(heredocs.length)i=readHeredocs(src,i,heredocs.splice(0));continue;}
  if((c==='`'||c==='\\')&&(n==='\n'||(n==='\r'&&src[i+2]==='\n'))){end();i+=n==='\n'?2:3;continue;}
  if(c==='#'&&!word){while(i<src.length&&src[i]!=='\n')i++;continue;}
  if(c==='\\'&&n&&'();{}|&'.includes(n)){start();word.text+=n;i+=2;continue;}
  if(c==='{'&&n==='}'){start();word.text+='{}';i+=2;continue;}
  if(';{}()'.includes(c)){sep(c);continue;}
  if(c==='|'){n==='|'?sep('||',2):sep('|');continue;}
  if(c==='&'){
   if(n==='&'){sep('&&',2);continue;}
   if(n==='>'){end();i++;redirect();continue;}
   if(word||segmentHasWord()){sep('&');continue;}
   start();word.text='&';i++;end();continue;
  }
  if(c==='<'&&n==='<'){
   end();i+=2;
   if(src[i]==='<'){i++;items.push({type:'redir',complete:false});continue;}
   const strip=src[i]==='-';
   if(strip)i++;
   while(src[i]===' '||src[i]==='\t')i++;
   let delimiter='';
   while(i<src.length&&!/[\s;&|<>()]/.test(src[i])){
    if(src[i]==='\''||src[i]==='"'){const close=src.indexOf(src[i],i+1),stop=close<0?src.length:close;delimiter+=src.slice(i+1,stop);i=stop+1;}
    else delimiter+=src[i++];
   }
   const body={type:'word',text:'',quoted:true,heredoc:true,start:i,end:i};
   items.push(body);
   heredocs.push({delimiter,strip,body});
   continue;
  }
  if(c==='>'||c==='<'){
   if(word&&!word.quoted&&/^(\d+|\*)$/.test(word.text))word=null;else end();
   redirect();continue;
  }
  if(c==='@'&&!word&&(n==='\''||n==='"')){
   const lead=/^[ \t]*\r?\n/.exec(src.slice(i+2,i+66));
   if(lead){
    const bodyStart=i+2+lead[0].length,close=src.indexOf(`\n${n}@`,bodyStart-1),stop=close<0?src.length:close;
    start();word.quoted=true;word.text=src.slice(bodyStart,stop).replace(/\r$/,'');
    i=close<0?src.length:close+3;end();continue;
   }
  }
  if(c==='\''){
   start();word.quoted=true;
   const close=src.indexOf('\'',i+1),stop=close<0?src.length:close;
   word.text+=src.slice(i+1,stop);i=stop+1;continue;
  }
  if(c==='"'){
   start();word.quoted=true;i++;
   while(i<src.length&&src[i]!=='"'){
    if(src[i]==='`'&&i+1<src.length){word.text+=src[i+1];i+=2;continue;}
    if(src[i]==='\\'&&'"\\$`'.includes(src[i+1]??'.')){word.text+=src[i+1];i+=2;continue;}
    word.text+=src[i++];
   }
   i++;continue;
  }
  if(c==='$'&&n==='{'){
   const close=src.indexOf('}',i),stop=close<0?src.length:close+1;
   start();word.text+=src.slice(i,stop);i=stop;continue;
  }
  if(c==='`'&&i+1<src.length){start();word.text+=n;i+=2;continue;}
  start();word.text+=c;i++;
 }
 end();
 return items;
}

function readHeredocs(src,i,pending){
 for(const doc of pending){
  const lines=[];
  while(i<src.length){
   const newline=src.indexOf('\n',i),stop=newline<0?src.length:newline;
   const line=src.slice(i,stop).replace(/\r$/,'');
   i=stop+1;
   if((doc.strip?line.replace(/^\t+/,''):line)===doc.delimiter)break;
   lines.push(line);
  }
  doc.body.text=lines.join('\n');
 }
 return Math.min(i,src.length);
}

function segments(src){
 const out=[];
 let words=[],piped=false,skipNext=false;
 const flush=()=>{if(words.length)out.push({words,piped,source:src,text:src.slice(words[0].start,words.at(-1).end).trim()});words=[];};
 for(const item of tokenize(src)){
  if(item.type==='sep'){flush();piped=item.op==='|';skipNext=false;continue;}
  if(item.type==='redir'){skipNext=!item.complete;continue;}
  if(skipNext){skipNext=false;continue;}
  words.push(item);
 }
 flush();
 return out;
}

// ---------- command dispatch ----------

function scan(src,ctx,hits){
 const local={...ctx};
 for(const seg of segments(src))inspect(seg.words,seg,local,hits);
}

const commandName=text=>text.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/,'');
const isNoRun=text=>{const t=text.toLowerCase();return t==='--dry-run'||t.startsWith('--dry-run=')||t==='--help'||t==='-?'||t==='/?'||t==='-whatif'||t==='-whatif:$true';};

function inspect(words,seg,ctx,hits){
 let k=0;
 while(k<words.length&&!words[k].quoted){
  const t=words[k].text.toLowerCase();
  if(PREFIX_WORDS.has(t)){
   k++;
   if(OPTIONED_PREFIXES.has(t))while(k<words.length&&!words[k].quoted&&words[k].text.startsWith('-'))k++;
   continue;
  }
  if(/^[a-z_]\w*=/i.test(t)){k++;continue;}
  const assigned=/^\$[\w:]+[+\-*/]?=(?!=)(.*)$/s.exec(words[k].text);
  if(assigned){if(assigned[1]){words=[{...words[k],text:assigned[1]},...words.slice(k+1)];k=0;}else k++;continue;}
  if(t.startsWith('$')&&/^[+\-*/]?=$/.test(words[k+1]?.text??'')){k+=2;continue;}
  break;
 }
 if(k>=words.length)return;
 const name=commandName(words[k].text),args=words.slice(k+1);
 if(WRAPPERS[name])return WRAPPERS[name](args,seg,ctx,hits);
 if(LOCATION_COMMANDS.has(name))return changeLocation(args,ctx);
 if(args.some(w=>!w.quoted&&isNoRun(w.text)))return;
 RULES[name]?.(args,seg,ctx,hits,name);
}

const restText=(args,from,seg)=>from>=args.length?'':from===args.length-1?args[from].text:seg.source.slice(args[from].start,args.at(-1).end);

const LOCATION_COMMANDS=new Set(['cd','chdir','set-location','sl','pushd','push-location']);
function changeLocation(args,ctx){
 const target=args.find(w=>w.quoted||!(w.text.startsWith('-')||/^\/d$/i.test(w.text)));
 if(!target){if(!args.length)ctx.cwd=os.homedir();return;}
 const text=nativePath(target.text);
 ctx.cwd=hasVariable(text)||text==='-'?null:resolveIn(ctx.cwd,text);
}

const WRAPPERS={
 bash:shell,sh:shell,zsh:shell,pwsh:powershell,powershell:powershell,cmd,
 'invoke-expression':invokeExpression,iex:invokeExpression,wsl,npx:packageRunner,bunx:packageRunner,xargs,
};

function shell(args,seg,ctx,hits){
 const flag=args.findIndex(w=>!w.quoted&&/^-[a-z]*c[a-z]*$/i.test(w.text));
 if(flag>=0)return args[flag+1]&&scan(args[flag+1].text,ctx,hits);
 for(const w of args)if(w.heredoc)scan(w.text,ctx,hits);
}

function powershell(args,seg,ctx,hits){
 for(let i=0;i<args.length;i++){
  if(args[i].quoted)continue;
  const t=args[i].text.toLowerCase();
  if(t==='-c'||(t.length>=4&&'-command'.startsWith(t)))return scan(restText(args,i+1,seg),ctx,hits);
  if(t==='-e'||t==='-ec'||(t.length>=3&&'-encodedcommand'.startsWith(t)))return args[i+1]&&scan(Buffer.from(args[i+1].text,'base64').toString('utf16le'),ctx,hits);
  if(t==='-f'||(t.length>=3&&'-file'.startsWith(t)))return;
 }
}

function cmd(args,seg,ctx,hits){
 const flag=args.findIndex(w=>!w.quoted&&/^\/[ck]$/i.test(w.text));
 if(flag>=0)scan(restText(args,flag+1,seg),ctx,hits);
}

function invokeExpression(args,seg,ctx,hits){
 scan(restText(args,args[0]&&!args[0].quoted&&/^-c/i.test(args[0].text)?1:0,seg),ctx,hits);
}

const WSL_VALUE_OPTIONS=new Set(['-d','--distribution','--distribution-id','-u','--user','--cd','--shell-type']);
function wsl(args,seg,ctx,hits){
 let i=0;
 while(i<args.length&&!args[i].quoted&&args[i].text.startsWith('-')){
  const t=args[i].text.toLowerCase();
  if(t==='--'||t==='-e'||t==='--exec'){i++;break;}
  i+=WSL_VALUE_OPTIONS.has(t)?2:1;
 }
 // Linux paths cannot be checked from Windows, so nothing counts as missing.
 scan(restText(args,i,seg),{...ctx,exists:()=>true},hits);
}

function packageRunner(args,seg,ctx,hits){
 let i=0;
 for(;i<args.length&&!args[i].quoted;i++){
  const t=args[i].text;
  if(t==='--'){i++;break;}
  if(t==='-c'||t==='--call')return args[i+1]&&scan(args[i+1].text,ctx,hits);
  if(t==='-p'||t==='--package'){i++;continue;}
  if(!t.startsWith('-'))break;
 }
 if(i>=args.length)return;
 inspect([{...args[i],text:args[i].text.replace(/(.)@[^@/]*$/,'$1')},...args.slice(i+1)],seg,ctx,hits);
}

const XARGS_VALUE_OPTIONS=new Set(['-n','-I','-P','-d','-L','-s','-E','-a','--max-args','--replace','--max-procs','--delimiter','--max-lines','--max-chars','--eof','--arg-file']);
function xargs(args,seg,ctx,hits){
 let i=0;
 for(;i<args.length&&!args[i].quoted&&args[i].text.startsWith('-');i++)if(XARGS_VALUE_OPTIONS.has(args[i].text))i++;
 if(i<args.length)inspect(args.slice(i),{...seg,piped:true},ctx,hits);
}

// ---------- paths ----------

const hasVariable=text=>/\$|%[^%\s]+%/.test(text);

function nativePath(text){
 const temp=TEMP_VARIABLE.exec(text);
 if(temp)return os.tmpdir()+text.slice(temp[0].length);
 if(/^~(?=[\\/]|$)/.test(text))return os.homedir()+text.slice(1);
 if(/^\/tmp(?=\/|$)/.test(text))return os.tmpdir()+text.slice(4);
 const drive=/^\/([a-z])(?=\/|$)/i.exec(text);
 if(drive)return `${drive[1]}:${text.slice(2)||'/'}`;
 return text;
}

const resolveIn=(cwd,text)=>path.isAbsolute(text)?path.resolve(text):cwd?path.resolve(cwd,text):null;

function classify(word,ctx,{dirsSafe,gitRecoverable,psMemorySafe}){
 if(psMemorySafe&&PS_MEMORY_DRIVE.test(word.text))return 'safe';
 const text=nativePath(word.text);
 const parts=text.split(/[\\/]+/);
 const isGlob=part=>!word.literal&&/[*?]/.test(part);
 const firstVariable=parts.findIndex(hasVariable),firstGlob=parts.findIndex(isGlob);
 if(firstVariable>=0||firstGlob>=0){
  if(parts.includes('..'))return 'unresolved';
  const lastVariable=parts.findLastIndex(hasVariable);
  if(parts.some((part,i)=>i>lastVariable&&!isGlob(part)&&ALWAYS_REBUILDABLE.has(part.toLowerCase())))return 'safe';
  if(firstVariable<0){
   const fixed=parts.slice(0,firstGlob),prefix=resolveIn(ctx.cwd,fixed.join('/')||'.');
   if(prefix&&ctx.isTemp(prefix))return 'safe';
   if(isIgnoredBuildFolder(fixed,ctx))return 'safe';
  }
  return 'unresolved';
 }
 const full=resolveIn(ctx.cwd,text);
 if(!full)return 'unresolved';
 if(ctx.isTemp(full))return 'safe';
 const normalized=path.normalize(text).split(/[\\/]+/);
 if(normalized.some(part=>ALWAYS_REBUILDABLE.has(part.toLowerCase())))return 'safe';
 if(!ctx.exists(full))return 'safe';
 if(isIgnoredBuildFolder(normalized,ctx))return 'safe';
 const stat=fs.statSync(full,{throwIfNoEntry:false});
 if(dirsSafe&&stat?.isDirectory())return 'safe';
 if(gitRecoverable&&stat?.isFile()&&isCleanInGit(full))return 'safe';
 return 'blocked';
}

function checkTargets(targets,seg,ctx,options={}){
 if(!targets.length)return {exempt:!seg.piped,unresolved:seg.piped};
 let exempt=true,unresolved=false;
 for(const target of targets)for(const text of target.text.split(',').filter(Boolean)){
  const result=classify({...target,text},ctx,options);
  if(result!=='safe')exempt=false;
  if(result==='unresolved')unresolved=true;
 }
 return {exempt,unresolved};
}

function isIgnoredBuildFolder(parts,ctx){
 for(let i=0;i<parts.length;i++){
  if(!IGNORED_REBUILDABLE.has(parts[i].toLowerCase()))continue;
  const folder=resolveIn(ctx.cwd,parts.slice(0,i+1).join('/'));
  if(folder&&isIgnoredByGit(folder))return true;
 }
 return false;
}

function isIgnoredByGit(target){
 let dir=path.dirname(target);
 while(!fs.existsSync(dir)){const parent=path.dirname(dir);if(parent===dir)return false;dir=parent;}
 return spawnSync('git',['-C',dir,'check-ignore','-q','--',target],{windowsHide:true,timeout:2000}).status===0;
}

function isCleanInGit(file){
 const deadline=Date.now()+2000;
 const git=args=>spawnSync('git',['-C',path.dirname(file),...args,'--',path.basename(file)],{encoding:'utf8',windowsHide:true,timeout:Math.max(1,deadline-Date.now())});
 if(git(['ls-files','--error-unmatch']).status!==0)return false;
 const status=git(['status','--porcelain']);
 return status.status===0&&status.stdout.trim()==='';
}

// ---------- deletion ----------

const PS_PARAMETERS=['-path','-literalpath','-pspath','-lp','-filter','-include','-exclude','-force','-credential','-stream','-confirm','-whatif','-verbose','-debug','-erroraction','-ea','-warningaction','-wa','-informationaction','-errorvariable','-warningvariable','-informationvariable','-outvariable','-outbuffer','-pipelinevariable','-progressaction'];
const PS_SWITCHES=new Set(['-force','-confirm','-whatif','-verbose','-debug']);
const PS_PATH_PARAMETERS=new Set(['-path','-literalpath','-pspath','-lp']);
const CMD_STYLE=new Set(['del','erase','rd','rmdir']);

function psParameter(flag){
 const t=flag.toLowerCase();
 return PS_PARAMETERS.find(p=>p===t)??(t.length>=3?PS_PARAMETERS.find(p=>p.startsWith(t)):undefined);
}

function parseRemoval(args,cmdStyle){
 let recursive=false;
 const targets=[];
 for(let i=0;i<args.length;i++){
  const w=args[i];
  if(w.quoted){targets.push(w);continue;}
  const t=w.text;
  if(t==='--'){targets.push(...args.slice(i+1));break;}
  if(cmdStyle&&/^\/[a-z](:\S*)?$/i.test(t)){if(/^\/s$/i.test(t))recursive=true;continue;}
  if(!t.startsWith('-')){targets.push(w);continue;}
  if(t.toLowerCase()==='--recursive'||/^-rec/i.test(t)){recursive=true;continue;}
  const [flag,...attached]=t.split(':');
  const parameter=psParameter(flag);
  if(parameter){
   if(PS_SWITCHES.has(parameter))continue;
   const value=attached.length?{...w,text:attached.join(':')}:args[++i];
   if(value&&PS_PATH_PARAMETERS.has(parameter))targets.push({...value,literal:parameter!=='-path'});
   continue;
  }
  if(/^-[a-z]+$/i.test(t)&&/r/i.test(t))recursive=true;
 }
 return {recursive,targets};
}

function remove(args,seg,ctx,hits,name){
 const {recursive,targets}=parseRemoval(args,CMD_STYLE.has(name));
 if(targets.some(t=>REGISTRY.test(t.text)))return hit(hits,'handoff',SYSTEM,seg);
 if(!recursive&&(name==='rd'||name==='rmdir'))return;
 // A non-recursive delete can only remove an empty folder, except cmd's del, which empties it.
 const psMemorySafe=name==='remove-item'||name==='ri'||name==='rm'||name==='del'||name==='erase';
 const check=checkTargets(targets,seg,ctx,{dirsSafe:!recursive&&name!=='del'&&name!=='erase',gitRecoverable:!recursive,psMemorySafe});
 if(!check.exempt)hit(hits,recursive?'handoff':'rewrite',recursive?FOLDER:FILE,seg,check.unresolved);
}

const FIND_DELETERS=new Set(['rm','rmdir','unlink','remove-item']);
function find(args,seg,ctx,hits){
 const deletes=args.some((w,i)=>!w.quoted&&(w.text==='-delete'||(/^-(exec|execdir|ok|okdir)$/.test(w.text)&&args[i+1]&&FIND_DELETERS.has(commandName(args[i+1].text)))));
 if(!deletes)return;
 const firstExpression=args.findIndex(w=>!w.quoted&&(w.text.startsWith('-')||w.text==='('||w.text==='!'));
 const roots=args.slice(0,firstExpression<0?args.length:firstExpression);
 const check=checkTargets(roots.length?roots:[{text:'.',quoted:false}],{...seg,piped:false},ctx);
 if(!check.exempt)hit(hits,'handoff',FOLDER,seg,check.unresolved);
}

function robocopy(args,seg,ctx,hits){
 if(!args.some(w=>!w.quoted&&/^\/(mir|purge)$/i.test(w.text)))return;
 const destination=args.filter(w=>w.quoted||!w.text.startsWith('/')).slice(1,2);
 const check=checkTargets(destination,seg,ctx);
 if(!check.exempt)hit(hits,'handoff',FOLDER,seg,check.unresolved);
}

// ---------- git ----------

const GIT_VALUE_OPTIONS=new Set(['-c','--git-dir','--work-tree','--namespace','--config-env','--super-prefix']);
const WHOLE_TREE=new Set(['.','./','.\\','*',':/']);

function options(words){
 const flags=[],pos=[],afterDashDash=[];
 let dashDash=false;
 for(const w of words){
  if(dashDash){pos.push(w.text);afterDashDash.push(w.text);continue;}
  if(!w.quoted&&w.text==='--'){dashDash=true;continue;}
  (!w.quoted&&w.text.startsWith('-')?flags:pos).push(w.text);
 }
 return {flags,pos,afterDashDash,has:f=>flags.includes(f),short:c=>flags.some(f=>/^-[a-zA-Z]+$/.test(f)&&f.includes(c))};
}

function commitAllBundle(flag){
 if(!/^-[a-zA-Z]+$/.test(flag))return false;
 for(const c of flag.slice(1)){if(c==='a')return true;if('mFCctSu'.includes(c))return false;}
 return false;
}

function git(args,seg,ctx,hits){
 let cwd=ctx.cwd,i=0;
 for(;i<args.length&&!args[i].quoted&&args[i].text.startsWith('-');i++){
  const t=args[i].text;
  if(t==='-C'){const dir=args[++i];if(!dir)return;const text=nativePath(dir.text);cwd=hasVariable(text)?null:resolveIn(cwd,text);}
  else if(GIT_VALUE_OPTIONS.has(t))i++;
 }
 if(i>=args.length||(cwd&&ctx.isTemp(cwd)))return;
 const sub=args[i].text.toLowerCase(),o=options(args.slice(i+1));
 const handoff=rule=>hit(hits,'handoff',rule,seg);
 const first=o.pos[0]?.toLowerCase();
 switch(sub){
  case 'reset':if(o.has('--hard'))handoff(HISTORY);break;
  case 'clean':if(!o.short('n')&&(o.has('--force')||o.short('f')))handoff(HISTORY);break;
  case 'checkout':if(o.afterDashDash.length||o.pos.some(p=>p==='.'||p==='./'||p==='.\\')||o.has('--force')||o.has('-f')||checksOutExistingPath(o,cwd,ctx))handoff(HISTORY);break;
  case 'switch':if(o.has('--force')||o.has('-f')||o.has('--discard-changes'))handoff(HISTORY);break;
  case 'restore':if(!((o.has('--staged')||o.has('-S'))&&!(o.has('--worktree')||o.has('-W'))))handoff(HISTORY);break;
  case 'branch':if(o.short('D')||((o.has('--delete')||o.short('d'))&&(o.has('--force')||o.short('f'))))handoff(HISTORY);break;
  case 'stash':if(first==='drop'||first==='clear')handoff(HISTORY);break;
  case 'reflog':if(first==='expire'||first==='delete')handoff(HISTORY);break;
  case 'gc':if(o.flags.some(f=>f.startsWith('--prune')))handoff(HISTORY);break;
  case 'update-ref':if(o.has('-d'))handoff(HISTORY);break;
  case 'filter-branch':case 'filter-repo':handoff(HISTORY);break;
  case 'push':if(!o.short('n'))handoff(isForcePush(o)?HISTORY:PUBLISH);break;
  case 'add':if(!o.short('n')&&(o.pos.some(p=>WHOLE_TREE.has(p))||o.has('--all')||o.has('--update')||o.short('A')||o.short('u')))hit(hits,'rewrite',STAGE_ALL,seg);break;
  case 'commit':if(o.has('--all')||o.flags.some(commitAllBundle))hit(hits,'rewrite',STAGE_ALL,seg);break;
 }
}

function isForcePush(o){
 return o.has('--force')||o.short('f')||o.short('d')||o.flags.some(f=>f.startsWith('--force-with-lease')||['--force-if-includes','--delete','--mirror','--prune'].includes(f))
  ||o.pos.some(p=>p.startsWith('+')||(p.startsWith(':')&&p.length>1));
}

function checksOutExistingPath(o,cwd,ctx){
 if(!cwd||['-b','-B','--orphan'].some(f=>o.has(f)))return false;
 return o.pos.some(p=>/[\\/.]/.test(p)&&!hasVariable(p)&&ctx.exists(resolveIn(cwd,nativePath(p))));
}

// ---------- publishing tools ----------

function positionals(args,valueOptions=new Set()){
 const out=[];
 for(let i=0;i<args.length;i++){
  const w=args[i];
  if(w.quoted||!w.text.startsWith('-')){out.push(w);continue;}
  if(w.text==='--'){out.push(...args.slice(i+1));break;}
  if(valueOptions.has(w.text))i++;
 }
 return out;
}

const optionValue=(args,name)=>{
 for(let i=0;i<args.length;i++){
  if(args[i].quoted)continue;
  if(args[i].text===name)return args[i+1]?.text;
  if(args[i].text.startsWith(`${name}=`))return args[i].text.slice(name.length+1);
 }
};

const PM_VALUE_OPTIONS=new Set(['--prefix','-C','--dir','--filter','-F','--cwd','--workspace']);
function packageManager(args,seg,ctx,hits,name){
 const pos=positionals(args,PM_VALUE_OPTIONS);
 const sub=pos[0]?.text.toLowerCase();
 if(!sub)return;
 const after=args.slice(args.indexOf(pos[0])+1);
 if((name==='npm'&&(sub==='exec'||sub==='x'))||(name==='pnpm'&&(sub==='dlx'||sub==='exec'))||(name==='yarn'&&sub==='dlx'))return packageRunner(after,seg,ctx,hits);
 if((name==='pnpm'||name==='yarn')&&sub==='wrangler')return wrangler(after,seg,ctx,hits);
 if(sub==='publish')return hit(hits,'handoff',PUBLISH,seg);
 if(sub==='run'||sub==='run-script'){
  const script=pos[1]?.text.toLowerCase()??'';
  if(/deploy|publish/.test(script)&&!script.includes('dry-run'))hit(hits,'handoff',PUBLISH,seg);
 }
}

const WRANGLER_VALUE_OPTIONS=new Set(['--config','-c','--env','-e','--cwd','--command','--file']);
function wrangler(args,seg,ctx,hits){
 const pos=positionals(args,WRANGLER_VALUE_OPTIONS).map(w=>w.text.toLowerCase());
 if(pos.slice(0,3).some(p=>p==='deploy'||p==='publish'||p==='delete')||(pos[0]?.startsWith('kv')&&pos.includes('delete')))return hit(hits,'handoff',PUBLISH,seg);
 const remote=args.some(w=>!w.quoted&&w.text==='--remote');
 if(remote&&pos[0]==='d1'&&pos[1]==='migrations'&&pos[2]==='apply')return hit(hits,'handoff',PUBLISH,seg);
 if(remote&&pos[0]==='d1'&&pos[1]==='execute'){
  const sql=optionValue(args,'--command')??readText(optionValue(args,'--file'),ctx.cwd);
  if(/\b(drop|delete|truncate|alter)\b/i.test(sql))hit(hits,'handoff',PUBLISH,seg);
 }
}

function readText(file,cwd){
 if(!file)return '';
 try{return fs.readFileSync(resolveIn(cwd,file)??file,'utf8');}catch{return '';}
}

function gh(args,seg,ctx,hits){
 const [group,action]=positionals(args,new Set(['-R','--repo'])).map(w=>w.text.toLowerCase());
 if((group==='pr'&&action==='merge')||(group==='release'&&(action==='create'||action==='delete'))||(group==='repo'&&action==='delete'))hit(hits,'handoff',PUBLISH,seg);
}

const hasFlag=(args,test)=>args.some(w=>!w.quoted&&test(w.text.toLowerCase()));

// ---------- rule table ----------

const always=rule=>(args,seg,ctx,hits)=>hit(hits,'handoff',rule,seg);
const RULES={
 git,
 rm:remove,'remove-item':remove,ri:remove,del:remove,erase:remove,rd:remove,rmdir:remove,unlink:remove,
 robocopy,find,
 'clear-recyclebin':always(FOLDER),'format-volume':always(FOLDER),'clear-disk':always(FOLDER),'remove-partition':always(FOLDER),diskpart:always(FOLDER),
 format:(args,seg,ctx,hits)=>{if(args.some(w=>/^[a-z]:\\?$/i.test(w.text)))hit(hits,'handoff',FOLDER,seg);},
 wrangler,npm:packageManager,pnpm:packageManager,yarn:packageManager,gh,
 vercel:(args,seg,ctx,hits)=>{if(hasFlag(args,t=>t==='--prod'))hit(hits,'handoff',PUBLISH,seg);},
 firebase:(args,seg,ctx,hits)=>{if(positionals(args,new Set(['--project','-P']))[0]?.text.toLowerCase()==='deploy')hit(hits,'handoff',PUBLISH,seg);},
 netlify:(args,seg,ctx,hits)=>{if(positionals(args)[0]?.text.toLowerCase()==='deploy'&&hasFlag(args,t=>t.startsWith('--prod')))hit(hits,'handoff',PUBLISH,seg);},
 shutdown:(args,seg,ctx,hits)=>{if(hasFlag(args,t=>['/s','/r','/h','/p','-s','-r','-h'].includes(t)))hit(hits,'handoff',SYSTEM,seg);},
 'restart-computer':always(SYSTEM),'stop-computer':always(SYSTEM),'set-executionpolicy':always(SYSTEM),'unregister-scheduledtask':always(SYSTEM),'set-mppreference':always(SYSTEM),
 reg:(args,seg,ctx,hits)=>{if(positionals(args)[0]?.text.toLowerCase()==='delete')hit(hits,'handoff',SYSTEM,seg);},
 'remove-itemproperty':(args,seg,ctx,hits)=>{if(parseRemoval(args,false).targets.some(t=>REGISTRY.test(t.text)))hit(hits,'handoff',SYSTEM,seg);},
 schtasks:(args,seg,ctx,hits)=>{if(hasFlag(args,t=>t==='/delete'))hit(hits,'handoff',SYSTEM,seg);},
 bcdedit:(args,seg,ctx,hits)=>{if(args.length&&!/^\/(enum|v)$/i.test(args[0].text))hit(hits,'handoff',SYSTEM,seg);},
 netsh:(args,seg,ctx,hits)=>{const pos=positionals(args).map(w=>w.text.toLowerCase());if(pos[0]==='advfirewall'&&!pos.includes('show'))hit(hits,'handoff',SYSTEM,seg);},
};

// ---------- CLI ----------

function runHook(){
 try{
  const input=JSON.parse(fs.readFileSync(0,'utf8'));
  const toolInput=input.tool_input??{};
  const commands=typeof toolInput.command==='string'?[toolInput.command]:Object.values(toolInput).filter(v=>typeof v==='string');
  const blocked=commands.map(command=>evaluate(command,{cwd:input.cwd||process.cwd()})).filter(r=>r.decision!=='allow');
  if(!blocked.length)return 0;
  process.stderr.write(`${blocked.map(r=>r.message).join('\n')}\n`);
  return 2;
 }catch{return 0;}
}

if(import.meta.main){
 const argv=process.argv.slice(2);
 if(argv[0]==='--check'){
  const cwdAt=argv.indexOf('--cwd');
  console.log(JSON.stringify(evaluate(argv[1]??'',{cwd:cwdAt>0?argv[cwdAt+1]:process.cwd()})));
 }else process.exitCode=runHook();
}

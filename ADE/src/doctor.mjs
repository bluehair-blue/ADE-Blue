// 점검 명령. 설치에 빠진 것과 연결마다의 상태를 한 줄씩 알리고 고치는 법을 적는다. 모델은 부르지 않는다.
// 사용: npm run doctor             점검
//       npm run doctor -- --live   켜진 연결마다 짧은 요청을 한 번 보낸다(사용량이 조금 든다)
//       npm run doctor -- --report 문제를 알릴 때 붙여 넣을 요약(비밀 값과 경로의 사용자 이름을 가린다)
// 비밀 값은 찍지 않는다. 환경변수와 로그인은 이름과 있음·없음만 찍는다.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadEnvFile,envFiles} from './env-file.mjs';

const OK='✔',BAD='✖',WARN='!';
const GIB=1024**3;
export const DISK_MIN_FREE_BYTES=1*GIB;
export const DISK_WARN_FREE_BYTES=5*GIB;

export function checkDiskFreeSpace(targetDir,{statfs=fs.statfsSync}={}){
 let dir=path.resolve(targetDir);
 while(!fs.existsSync(dir)){const parent=path.dirname(dir);if(parent===dir)break;dir=parent;}
 try{
  const info=statfs(dir);
  const freeBytes=Number(info.bavail)*Number(info.bsize);
  if(!Number.isFinite(freeBytes)||freeBytes<0)return {status:WARN,detail:`${dir}: 여유 용량을 확인하지 못함`};
  const gib=(freeBytes/GIB).toFixed(1);
  if(freeBytes<DISK_MIN_FREE_BYTES)return {status:BAD,freeBytes,detail:`${dir} 여유 ${gib} GiB (1 GiB 미만)`,fix:'디스크 공간을 비운 뒤 실행하세요. 오래된 기록은 scripts/Compact-RequestRecords.mjs로 줄일 수 있습니다.'};
  if(freeBytes<DISK_WARN_FREE_BYTES)return {status:WARN,freeBytes,detail:`${dir} 여유 ${gib} GiB (5 GiB 미만)`,fix:'여유 공간이 적습니다. 불필요한 임시·백업 파일을 정리하세요.'};
  return {status:OK,freeBytes,detail:`${dir} 여유 ${gib} GiB`};
 }catch(error){
  return {status:WARN,detail:`${dir}: 여유 용량 확인 실패 (${error.message})`};
 }
}
const run=(command,args,env)=>{const result=spawnSync(command,args,{encoding:'utf8',windowsHide:true,timeout:15000,...(env?{env}:{})});return {ok:result.status===0,out:`${result.stdout??''}${result.stderr??''}`.trim()};};
const firstLine=text=>String(text).split(/\r?\n/).find(Boolean)??'';

// 경로의 사용자 이름과 홈 폴더를 가린다. --report에 쓴다.
const escapeRegExp=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export function maskPaths(text,{home=os.homedir(),user=os.userInfo().username}={}){
 let out=String(text);
 // Windows의 경로는 대소문자를 가리지 않는다. 홈 폴더는 \와 / 어느 쪽으로 적혀도 가린다.
 if(home)out=out.replace(new RegExp(escapeRegExp(home).replace(/\\\\|\//g,'[\\\\/]'),'gi'),'~');
 if(user&&user.length>1)out=out.replace(new RegExp(`(?<=[\\\\/])${escapeRegExp(user)}(?=[\\\\/:\\s.,)]|$)`,'gim'),'<user>');
 // 오류 글에 섞인 주소의 질의(키가 들어갈 수 있다)는 지운다.
 return out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g,'$1?…');
}

async function portState(port){
 try{const health=await (await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1500)})).json();if(health.service==='project-ade')return {state:'ade',version:health.version};}catch{}
 return new Promise(resolve=>{const server=net.createServer();server.once('error',()=>resolve({state:'busy'}));server.listen(port,'127.0.0.1',()=>server.close(()=>resolve({state:'free'})));});
}

export async function collect({live=false}={}){
 const rows=[],add=(status,item,detail,fix)=>rows.push({status,item,detail,...(fix?{fix}:{})});
 const loadedEnv=loadEnvFile();
 let config,settings;
 try{config=await import('./config.mjs');settings=(await import('./settings.mjs')).resolveSettings();}catch(error){add(BAD,'설정',error.message,'settings/settings.json의 그 키를 고치세요. 예시는 settings.example/INDEX.md에 있습니다.');return rows;}

 // 준비물
 const [major,minor]=process.versions.node.split('.').map(Number);
 add(major>22||major===22&&minor>=19?OK:BAD,'Node',process.version,major>22||major===22&&minor>=19?undefined:'Node 22.19 이상을 설치하세요.');
 const git=run('git',['--version']);add(git.ok?OK:BAD,'Git',git.ok?firstLine(git.out):'없음',git.ok?undefined:'Git for Windows를 설치하세요.');
 const gh=run('gh',['--version']);
 if(!gh.ok)add(WARN,'GitHub CLI(gh)','없음','위젯 실행 파일을 Release에서 받을 때 씁니다. winget install GitHub.cli 뒤 gh auth login.');
 else{const auth=run('gh',['auth','status']);add(auth.ok?OK:WARN,'GitHub CLI(gh)',`${firstLine(gh.out)}, 로그인 ${auth.ok?'있음':'없음'}`,auth.ok?undefined:'gh auth login으로 로그인하세요.');}
 if(process.platform==='win32'){
  const wt=run('where.exe',['wt.exe']);add(wt.ok?OK:WARN,'Windows Terminal',wt.ok?'있음':'없음',wt.ok?undefined:'Pi 콘솔 창에 씁니다. Microsoft Store에서 Windows Terminal을 설치하세요.');
  const pwsh=run('pwsh',['-NoProfile','-Command','$PSVersionTable.PSVersion.ToString()']),pwshOk=pwsh.ok&&Number(firstLine(pwsh.out).split('.')[0])>=7;
  add(pwshOk?OK:WARN,'PowerShell 7',pwsh.ok?firstLine(pwsh.out):'없음',pwshOk?undefined:'Claude 사용량 줄과 휴지통 도우미가 씁니다. winget install Microsoft.PowerShell.');
  const dotnet=run('dotnet',['--list-runtimes']),desktop=dotnet.ok&&/Microsoft\.WindowsDesktop\.App 10\./.test(dotnet.out);
  add(desktop?OK:WARN,'.NET Desktop Runtime 10',desktop?'있음':'없음',desktop?undefined:'위젯이 씁니다. winget install Microsoft.DotNet.DesktopRuntime.10');
  const sdk=dotnet.ok&&/^10\./m.test(run('dotnet',['--list-sdks']).out);
  const helper=fs.existsSync(path.join(config.appRoot,'native','desktop','bin','Release','net10.0-windows','AdeDesktop.exe'));
  add(helper?OK:WARN,'화면 조작 도우미(AdeDesktop.exe)',helper?'있음':'없음',helper?undefined:sdk?'ADE 폴더에서 npm run desktop:build':'.NET 10 SDK를 설치한 뒤 ADE 폴더에서 npm run desktop:build');
  // 지워진 뒤에도 키가 남아 pv가 비거나 0.0.0.0일 수 있다.
  const webview=['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}','HKCU\\Software\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'].some(key=>{const result=run('reg',['query',key,'/v','pv']),version=result.out.match(/pv\s+REG_SZ\s+(\S+)/)?.[1];return result.ok&&!!version&&version!=='0.0.0.0';});
  add(webview?OK:WARN,'WebView2 런타임',webview?'있음':'없음',webview?undefined:'위젯의 관제 창이 씁니다. Microsoft의 WebView2 Evergreen 런타임을 설치하세요.');
 }
 try{const {chromium}=await import('playwright'),browser=chromium.executablePath();add(fs.existsSync(browser)?OK:WARN,'Playwright 브라우저',fs.existsSync(browser)?'있음':'없음',fs.existsSync(browser)?undefined:'ADE 폴더에서 npx playwright install chromium');}
 catch(error){add(WARN,'Playwright 브라우저','확인하지 못함: '+error.message,'ADE 폴더에서 npm ci');}

 // 설정
 add(OK,'설정 폴더',settings.settingsDir&&fs.existsSync(path.join(settings.settingsDir,'settings.json'))?`${settings.settingsDir}의 settings.json`:`settings.json 없음(기본값으로 켜짐)`);
 add(OK,'.env',loadedEnv.files.length?`${loadedEnv.files.join(', ')}에서 ${loadedEnv.loaded.length}개 이름을 읽음`:`없음(찾은 자리: ${envFiles().join(', ')||'없음'})`);
 try{fs.mkdirSync(settings.runtimeDir,{recursive:true});const probe=path.join(settings.runtimeDir,`.doctor-${process.pid}`);fs.writeFileSync(probe,'');fs.rmSync(probe);add(OK,'런타임 폴더',settings.runtimeDir+' (쓰기 가능)');}
 catch(error){add(BAD,'런타임 폴더',`${settings.runtimeDir}: ${error.message}`,'settings.json의 runtimeDir를 쓸 수 있는 폴더로 바꾸세요.');}
 const disk=checkDiskFreeSpace(settings.runtimeDir);
 add(disk.status,'디스크 여유 용량',disk.detail,disk.fix);
 const port=await portState(settings.port);
 add(port.state==='busy'?BAD:OK,'포트',`${settings.port}: ${port.state==='ade'?`ADE ${port.version}이 켜져 있음`:port.state==='free'?'비어 있음':'다른 프로그램이 쓰고 있음'}`,port.state==='busy'?'settings.json의 port를 다른 번호로 바꾸세요.':undefined);
 const projects=settings.projects,folders=[projects.workspaceRoot,...projects.roots.map(root=>root.path),...projects.paths].filter(Boolean);
 const missingFolders=folders.filter(folder=>!fs.existsSync(folder));
 add(folders.length&&!missingFolders.length?OK:WARN,'프로젝트 폴더',folders.length?folders.map(folder=>`${folder}${fs.existsSync(folder)?'':' (없음)'}`).join(', '):'없음',!folders.length?'settings.json의 projects.roots에 프로젝트를 모아 둔 폴더를 적으세요.':missingFolders.length?'없는 폴더의 경로를 고치거나 settings.json에서 빼세요.':undefined);
 add(settings.policyFile?(fs.existsSync(settings.policyFile)?OK:BAD):WARN,'개인 지침(policyFile)',settings.policyFile?`${settings.policyFile}${fs.existsSync(settings.policyFile)?'':' (없음)'}`:'비어 있음(지침 없이 지시)',settings.policyFile&&!fs.existsSync(settings.policyFile)?'파일을 만들거나 policyFile을 비우세요. 지정한 파일이 없으면 워커가 지시를 보내지 않습니다.':undefined);
 if(settings.skillsDir)add(fs.existsSync(settings.skillsDir)?OK:WARN,'공용 스킬(skillsDir)',settings.skillsDir+(fs.existsSync(settings.skillsDir)?'':' (없음)'));
 add(OK,'모델 추가 파일',settings.modelsFile??'없음(Pi 내장 목록만)');
 if(settings.routing.agyFirst){
  const {agyExecutable,agyEnvironment}=await import('./agy-cli.mjs'),agy=agyExecutable({configured:settings.agyExe}),version=agy&&run(agy,['--version'],agyEnvironment());
  add(version?.ok?OK:WARN,'AGY 먼저(routing.agyFirst)',!agy?'실행 파일 없음(기존 연결로 보냄)':version.ok?`${agy} ${firstLine(version.out)}`:`${agy} 실행 실패: ${firstLine(version.out)}`,version?.ok?undefined:'AGY CLI를 설치하거나 settings.json의 agyExe에 실행 파일 경로를 적으세요.');
  // ADE는 Google 자격 변수를 빼고 AGY를 띄우지만, gcloud가 사용자 폴더에 둔 기본 자격 파일은 AGY가 스스로 찾을 수 있다.
  const gcloudDefault=process.env.APPDATA&&path.join(process.env.APPDATA,'gcloud','application_default_credentials.json');
  if(gcloudDefault&&fs.existsSync(gcloudDefault))add(WARN,'AGY와 gcloud 기본 자격',`${gcloudDefault}가 있습니다. AGY의 구독 로그인이 풀리면 이 자격으로 Vertex 요금이 나갈 수 있습니다.`,'AGY를 열어 구독 계정으로 로그인돼 있는지 확인하세요.');
 }

 // 연결
 const vertexKey=process.env.GOOGLE_APPLICATION_CREDENTIALS;
 if(vertexKey&&!fs.existsSync(vertexKey))add(BAD,'Vertex 키 파일',`GOOGLE_APPLICATION_CREDENTIALS의 파일이 없습니다: ${vertexKey}`,'settings/.env의 경로를 서비스 계정 키 파일의 실제 경로로 고치세요.');
 const {discoverProviders,createConnectionRuntime,SharedCredentialStore}=await import('./model-runtime.mjs'),{providerReason}=await import('./workers.mjs');
 const connections=await discoverProviders();
 if(!connections.length)add(BAD,'연결','쓸 수 있는 연결이 없습니다.',(await import('./connections.mjs')).NO_CONNECTION);
 for(const connection of connections)add(connection.available?OK:BAD,`연결 ${connection.label}`,`${connection.provider}${connection.model?'/'+connection.model:''}, ${connection.transport==='official-claude-cli'?'Claude Code 실행':'Pi'}, ${connection.available?'켜짐':'꺼짐'}${connection.authSource?` (${connection.authSource})`:''}`,connection.available?undefined:providerReason(connection));
 if(live){
  // 연결 하나를 그대로 부른다. Copilot 먼저 보내기와 연결 전환을 거치면 고장 난 연결이 다른 연결로 넘어가 통과한다.
  const {runtime:pi,close}=await createConnectionRuntime(new SharedCredentialStore({runtimeDir:settings.runtimeDir}),settings.runtimeDir);
  try{for(const connection of connections.filter(connection=>connection.available)){
   if(connection.transport==='official-claude-cli'){add(WARN,`실제 요청 ${connection.label}`,'건너뜀(Claude Code 실행 연결은 위임 워커로 확인한다)');continue;}
   const started=Date.now();
   try{
    const model=pi.getModel(connection.provider,connection.model??undefined)??(await pi.getAvailable(connection.provider))[0];
    if(!model)throw Error('모델을 찾지 못했습니다.');
    const reply=await pi.completeSimple(model,{messages:[{role:'user',content:[{type:'text',text:'Reply with the single word OK.'}],timestamp:Date.now()}]},{signal:AbortSignal.timeout(90000)});
    const failed=['error','aborted'].includes(reply.stopReason)||!!reply.errorMessage,text=(reply.content??[]).map(part=>part.text??'').join('').trim();
    add(failed?BAD:OK,`실제 요청 ${connection.label}`,failed?`${reply.stopReason}: ${reply.errorMessage??''}`:`${model.id}, ${((Date.now()-started)/1000).toFixed(1)}초, 답: ${text.slice(0,40)}`);
   }catch(error){add(BAD,`실제 요청 ${connection.label}`,error.message);}
  }}finally{close();}
 }
 return rows;
}

export function format(rows,{report=false}={}){
 const lines=rows.map(row=>`${row.status} ${row.item}: ${row.detail}${row.fix?`\n    → ${row.fix}`:''}`);
 const text=(report?[`ADE 점검 요약 (${new Date().toISOString().slice(0,10)}, ${process.platform} ${os.release()}, Node ${process.version})`,...lines]:lines).join('\n');
 // 실제 요청의 오류 글에는 공급자가 돌려준 주소가 섞일 수 있어 요약이 아니어도 질의를 지운다.
 return report?maskPaths(text):text.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g,'$1?…');
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),rows=await collect({live:args.includes('--live')});
 console.log(format(rows,{report:args.includes('--report')}));
 const failed=rows.filter(row=>row.status===BAD).length,warned=rows.filter(row=>row.status===WARN).length;
 console.log(`\n${failed?`${BAD} 고칠 것 ${failed}개`:`${OK} 막는 것 없음`}${warned?`, ${WARN} 확인할 것 ${warned}개`:''}`);
 // 점검 명령은 빠진 것을 알리는 일이라 설정을 읽지 못할 때만 실패로 끝난다. --live에서 실제 요청이 실패하면 2로 끝난다(자동화가 구분하도록).
 process.exitCode=rows.some(row=>row.item==='설정'&&row.status===BAD)?1:rows.some(row=>row.item.startsWith('실제 요청')&&row.status===BAD)?2:0;
}

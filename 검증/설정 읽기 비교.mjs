// 같은 설정 폴더를 Node(ADE/src/settings.mjs), PowerShell(Settings.ps1), 위젯(--print-settings)이 같게 읽는지 본다.
// 사용: node "검증/설정 읽기 비교.mjs" [위젯 exe]   기본은 app-후보\AdeBlue.exe. 모델을 부르지 않고 이 PC의 설정을 바꾸지 않는다.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root=path.resolve(import.meta.dirname,'..');
const widget=path.resolve(process.argv[2]??path.join(root,'app-후보','AdeBlue.exe'));
if(!fs.existsSync(widget))throw Error(`위젯 실행 파일이 없습니다: ${widget}. 먼저 dotnet publish src\\AdeBlue.csproj -c Release -o app-후보`);
const {resolveSettings}=await import(new URL('../ADE/src/settings.mjs',import.meta.url));

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'settings-compare-'));
const home=path.join(temp,'home');
const folder=(name,data)=>{const dir=path.join(temp,name);fs.mkdirSync(dir);if(data)fs.writeFileSync(path.join(dir,'settings.json'),'﻿'+JSON.stringify(data));return dir;};
const names=['ADE_RUNTIME_DIR','ADE_PORT','ADE_SETTINGS_DIR','NODE_TEST_CONTEXT'];
const baseEnv=()=>{const env={...process.env,USERPROFILE:home,FIXTURE_LIB:path.join(temp,'lib')};for(const name of names)delete env[name];return env;};
const cases=[
 ['예시 설정',path.join(root,'settings.example'),{}],
 ['settings.json 없음',folder('empty'),{}],
 ['~와 포트, 글꼴',folder('home',{runtimeDir:'~/rt',port:51000,widget:{font:'Malgun Gothic'}}),{}],
 ['%이름%과 상대 경로',folder('vars',{runtimeDir:'%FIXTURE_LIB%\\rt',port:'52000'}),{}],
 ['상대 경로',folder('relative',{runtimeDir:'some/runtime'}),{}],
 ['드라이브 없는 \\ 경로',folder('rooted',{runtimeDir:'\\adeblue-compare-rt'}),{}],
 ['환경변수가 먼저',folder('env',{runtimeDir:'file-rt',port:51000}),{ADE_RUNTIME_DIR:path.join(temp,'env-rt'),ADE_PORT:'53000'}],
];

let failed=0;
try{
 for(const [label,dir,extra] of cases){
  const env={...baseEnv(),ADE_SETTINGS_DIR:dir,...extra};
  const node=resolveSettings({env});
  const ps=JSON.parse(execFileSync('powershell',['-NoProfile','-ExecutionPolicy','Bypass','-Command',`. '${path.join(root,'Settings.ps1')}'; Get-AdeBlueSettings | Select-Object settingsDir,runtimeDir,port | ConvertTo-Json -Compress`],{env,encoding:'utf8'}));
  const own=JSON.parse(execFileSync(widget,['--print-settings'],{env,encoding:'utf8'}));
  const values=[['Node',node],['PowerShell',ps],['위젯',own]].map(([who,v])=>[who,{settingsDir:v.settingsDir,runtimeDir:v.runtimeDir,port:v.port}]);
  const same=values.every(([,v])=>JSON.stringify(v)===JSON.stringify(values[0][1]));
  if(!same)failed++;
  console.log(`${same?'✔':'✖'} ${label}: ${same?`${values[0][1].runtimeDir}, ${values[0][1].port}`:values.map(([who,v])=>`\n    ${who} ${JSON.stringify(v)}`).join('')}${own.font?` (위젯 글꼴 ${own.fontFamily})`:''}`);
 }
}finally{fs.rmSync(temp,{recursive:true,force:true});}
console.log(failed?`✖ ${failed}개가 다릅니다`:'✔ 세 읽기가 모두 같습니다');
process.exitCode=failed?1:0;

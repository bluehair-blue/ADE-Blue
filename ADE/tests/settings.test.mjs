import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {repoRoot,resolveSettings,settingsDir,expandPath} from '../src/settings.mjs';
import {connectionConfig} from '../src/platform/ade-connections.mjs';

const run=promisify(execFile);
const exampleDir=path.join(repoRoot,'settings.example');
const settingsScript=path.join(repoRoot,'Settings.ps1');
const adeNames=['ADE_RUNTIME_DIR','ADE_PORT','ADE_LIBRARY_ROOT','ADE_MCP_CONFIG','ADE_SETTINGS_DIR','ADE_CLAUDE_EXE'];

// 서버를 띄우는 검사는 서버가 끝난 뒤에 지워야 하므로 before에 서버 종료를 넘긴다.
function tempDir(t,before=async()=>{}){
 const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'ade-settings-'));
 t.after(async()=>{await before();fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
 return dir;
}
// 검사를 돌리는 셸의 ADE_ 값이 섞이지 않게 지운 환경을 만든다.
function cleanEnv(extra={}){const env={...process.env};for(const name of adeNames)delete env[name];return {...env,...extra};}
function writeSettings(dir,data){fs.writeFileSync(path.join(dir,'settings.json'),'﻿'+JSON.stringify(data));}

const noProjects={workspaceRoot:null,roots:[],paths:[],newProjectDir:null,notes:null,indexSkip:[]};
const noConnections={connections:[],modelsFile:null,defaults:{main:null,worker:null,consult:[]},routing:{copilotFirst:false,agyFirst:false,claudeCliFirst:false,claudeChrome:false,quotaReserveRatio:0.2},claudeExe:null,agyExe:null};
const defaultsFor=dir=>({settingsDir:dir,runtimeDir:path.join(repoRoot,'runtime'),port:47950,mcpConfigPath:path.join(repoRoot,'runtime','mcp-config.toml'),policyFile:null,skillsDir:null,projects:noProjects,...noConnections});

test('a settings folder without settings.json starts on the defaults',t=>{
 const dir=tempDir(t);
 assert.deepEqual(resolveSettings({env:cleanEnv({ADE_SETTINGS_DIR:dir})}),defaultsFor(dir));
});

test('the example settings file holds exactly the built-in defaults',()=>{
 // 예시의 mcp-config.toml은 서버 절이 모두 주석이라 읽혀도 MCP 서버 0개다.
 assert.deepEqual(resolveSettings({env:cleanEnv({ADE_SETTINGS_DIR:exampleDir})}),{...defaultsFor(exampleDir),mcpConfigPath:path.join(exampleDir,'mcp-config.toml')});
 assert.deepEqual(connectionConfig(path.join(exampleDir,'mcp-config.toml')),{});
});

test('settings.json values resolve relative paths, ~ and %VARIABLES% and ignore unknown keys',t=>{
 const dir=tempDir(t),home=tempDir(t);
 writeSettings(dir,{runtimeDir:'some/runtime',port:51000,policyFile:'~/AGENTS.md',skillsDir:'~/skills',projects:{workspaceRoot:'~/space',roots:['shared',{path:'%FIXTURE_LIB%/apps',category:'apps',nested:['group']}],paths:['~/one'],notes:'Workspace notes.',indexSkip:['old'],unknownNested:true},unknownTop:{a:1}});
 fs.writeFileSync(path.join(dir,'mcp-config.toml'),'');
 const env=cleanEnv({ADE_SETTINGS_DIR:dir,USERPROFILE:home,FIXTURE_LIB:path.join(home,'lib')});
 assert.deepEqual(resolveSettings({env}),{settingsDir:dir,runtimeDir:path.join(repoRoot,'some','runtime'),port:51000,mcpConfigPath:path.join(dir,'mcp-config.toml'),policyFile:path.join(home,'AGENTS.md'),skillsDir:path.join(home,'skills'),
  projects:{workspaceRoot:path.join(home,'space'),roots:[{path:path.join(repoRoot,'shared'),category:'shared',nested:[]},{path:path.join(home,'lib','apps'),category:'apps',nested:['group']}],paths:[path.join(home,'one')],newProjectDir:path.join(repoRoot,'shared'),notes:'Workspace notes.',indexSkip:['old']},...noConnections});
 assert.equal(expandPath('%FIXTURE_LIB%\\x',env),path.join(home,'lib','x'));
 assert.equal(expandPath('%NOT_DEFINED_ANYWHERE%',env),path.join(repoRoot,'%NOT_DEFINED_ANYWHERE%'));
 assert.equal(expandPath('~',env),home);
});

test('environment variables come before settings.json',t=>{
 const dir=tempDir(t),other=tempDir(t);
 writeSettings(dir,{runtimeDir:'file-runtime',port:51000,projects:{workspaceRoot:'file-space'}});
 const env=cleanEnv({ADE_SETTINGS_DIR:dir,ADE_RUNTIME_DIR:path.join(other,'rt'),ADE_PORT:'0',ADE_LIBRARY_ROOT:other,ADE_MCP_CONFIG:path.join(other,'m.toml')});
 assert.deepEqual(resolveSettings({env}),{settingsDir:dir,runtimeDir:path.join(other,'rt'),port:0,mcpConfigPath:path.join(other,'m.toml'),policyFile:null,skillsDir:null,projects:{...noProjects,workspaceRoot:other},...noConnections});
});

test('tests read no settings unless a settings folder is named',()=>{
 assert.equal(settingsDir({NODE_TEST_CONTEXT:'child-v8'}),null);
 assert.equal(settingsDir({}),path.join(repoRoot,'settings'));
 assert.deepEqual(resolveSettings({env:{NODE_TEST_CONTEXT:'child-v8'}}),defaultsFor(null));
});

test('a broken settings file or port stops with the file named',t=>{
 const dir=tempDir(t);
 fs.writeFileSync(path.join(dir,'settings.json'),'{"port":');
 assert.throws(()=>resolveSettings({env:cleanEnv({ADE_SETTINGS_DIR:dir})}),error=>error.message.includes(path.join(dir,'settings.json')));
 for(const port of ['abc',true,1.5,'0x10','1e2',' 80',70000]){writeSettings(dir,{port});assert.throws(()=>resolveSettings({env:cleanEnv({ADE_SETTINGS_DIR:dir})}),/포트/,String(port));}
 assert.throws(()=>resolveSettings({env:cleanEnv({ADE_SETTINGS_DIR:dir,ADE_PORT:'70000'})}),/ADE_PORT/);
 for(const [projects,where] of [[[],'projects:'],[{roots:'projects'},'projects.roots:'],[{roots:[{category:'x'}]},'projects.roots[0].path'],[{roots:[{path:'a',nested:'b'}]},'projects.roots[0].nested'],[{paths:[1]},'projects.paths[0]'],[{indexSkip:[' ']},'projects.indexSkip[0]'],[{notes:5},'projects.notes']]){
  writeSettings(dir,{projects});assert.throws(()=>resolveSettings({env:cleanEnv({ADE_SETTINGS_DIR:dir})}),error=>error.message.includes(where),where);
 }
});

test('connections, defaults and routing are read with their rules and wrong shapes are named',t=>{
 const dir=tempDir(t),env=cleanEnv({ADE_SETTINGS_DIR:dir});
 writeSettings(dir,{connections:[{id:'mine',provider:'openai',model:'gpt-x'},{id:'cli',label:'Claude Code',provider:'anthropic',transport:'claude-cli'},{id:'local',provider:'ollama'}],
  defaults:{main:'mine',worker:{connection:'local',model:'qwen',thinkingLevel:'low'},consult:['cli',{connection:'local'}]},routing:{copilotFirst:true,agyFirst:true,claudeCliFirst:true,claudeChrome:'read',quotaReserveRatio:0.25},claudeExe:'~/bin/claude.exe',agyExe:'~/bin/agy.exe'});
 const settings=resolveSettings({env});
 assert.deepEqual(settings.connections,[{id:'mine',label:'mine',provider:'openai',model:'gpt-x',transport:'pi'},{id:'cli',label:'Claude Code',provider:'anthropic',model:null,transport:'claude-cli'},{id:'local',label:'local',provider:'ollama',model:null,transport:'pi'}]);
 assert.deepEqual(settings.defaults,{main:{connection:'mine'},worker:{connection:'local',model:'qwen',thinkingLevel:'low'},consult:[{connection:'cli'},{connection:'local'}]});
 assert.deepEqual(settings.routing,{copilotFirst:true,agyFirst:true,claudeCliFirst:true,claudeChrome:'read',quotaReserveRatio:0.25});assert.equal(settings.claudeExe,path.join(env.USERPROFILE,'bin','claude.exe'));assert.equal(settings.agyExe,path.join(env.USERPROFILE,'bin','agy.exe'));
 for(const [data,where] of [[{connections:[{id:'a b',provider:'x'}]},'connections[0].id'],[{connections:[{id:'a',provider:'x'},{id:'a',provider:'y'}]},'connections[1].id'],[{connections:[{id:'a'}]},'connections[0].provider'],
  [{connections:[{id:'a',provider:'x',transport:'ssh'}]},'connections[0].transport'],[{connections:[{id:'a',provider:'x'}],defaults:{main:'b'}},'defaults.main.connection'],[{defaults:{worker:{connection:'a',thinkingLevel:'huge'}}},'defaults.worker.thinkingLevel'],
  [{routing:{copilotFirst:'yes'}},'routing.copilotFirst'],[{routing:{agyFirst:1}},'routing.agyFirst'],[{routing:{claudeCliFirst:'yes'}},'routing.claudeCliFirst'],[{routing:{claudeChrome:1}},'routing.claudeChrome'],[{routing:{claudeChrome:'all'}},'routing.claudeChrome'],[{routing:{quotaReserveRatio:1}},'routing.quotaReserveRatio'],[{routing:{quotaReserveRatio:-0.1}},'routing.quotaReserveRatio'],[{connections:[{id:'cli',provider:'anthropic',transport:'claude-cli'}],defaults:{main:'cli'}},'defaults.main'],[{defaults:null},'defaults'],[{connections:{}},'connections']]){
  writeSettings(dir,data);assert.throws(()=>resolveSettings({env}),error=>error.message.includes(where),where);
 }
});

test('config.mjs exports what the settings say',async t=>{
 const dir=tempDir(t);writeSettings(dir,{runtimeDir:path.join(dir,'rt'),port:51234,projects:{roots:[path.join(dir,'p')],notes:'N',indexSkip:['z']}});
 const code="import('./src/config.mjs').then(m=>console.log(JSON.stringify({runtimeDir:m.runtimeDir,port:m.port,projectsConfig:m.projectsConfig,projectNotes:m.projectNotes,indexSkip:m.indexSkip,skillsDir:m.skillsDir})))";
 const {stdout}=await run(process.execPath,['-e',code],{cwd:path.join(repoRoot,'ADE'),env:cleanEnv({ADE_SETTINGS_DIR:dir}),windowsHide:true});
 assert.deepEqual(JSON.parse(stdout),{runtimeDir:path.join(dir,'rt'),port:51234,projectsConfig:{workspaceRoot:null,roots:[{path:path.join(dir,'p'),category:'p',nested:[]}],paths:[],newProjectDir:path.join(dir,'p')},projectNotes:'N',indexSkip:['z'],skillsDir:null});
});

test('a server without project folders in the settings starts with no projects and no workspace',async t=>{
 let child,closed=Promise.resolve();
 const dir=tempDir(t,async()=>{child?.kill();await closed;}),runtime=path.join(dir,'rt');writeSettings(dir,{runtimeDir:runtime,port:0});
 child=spawn(process.execPath,[path.join(repoRoot,'ADE','src','server.mjs')],{cwd:path.join(repoRoot,'ADE'),env:cleanEnv({ADE_SETTINGS_DIR:dir,ADE_ENV_FILE:path.join(dir,'missing.env')}),windowsHide:true,stdio:['ignore','pipe','pipe']});
 closed=new Promise(resolve=>child.once('close',resolve));
 let output='',errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
 const url=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('server did not start: '+errors)),30000);
  child.stdout.on('data',chunk=>{output+=chunk;const found=output.match(/ADE_URL=(\S+)/);if(found){clearTimeout(timer);resolve(found[1]);}});
  child.once('exit',code=>{clearTimeout(timer);reject(Error('server exited '+code+': '+errors));});
 });
 const state=await(await fetch(url+'/api/state',{signal:AbortSignal.timeout(10000)})).json();
 assert.equal(state.libraryRoot,null);
 assert.deepEqual(state.projects,[]);
 assert.equal(fs.existsSync(path.join(runtime,'workspace')),false);
});

test('Settings.ps1 reads the same values as settings.mjs',{skip:process.platform!=='win32'},async t=>{
 const custom=tempDir(t),home=tempDir(t);
 writeSettings(custom,{runtimeDir:'%FIXTURE_LIB%/runtime/',port:'51000',policyFile:'%FIXTURE_LIB%\\policy.md',skillsDir:'skills',projects:{workspaceRoot:'~\\space',roots:['one/',{path:'%FIXTURE_LIB%\\two',category:'Two',nested:['a','b']}],paths:['~/single'],newProjectDir:'new',notes:'노트',indexSkip:['archives']},extra:[1,2]});
 const nullProjects=tempDir(t);writeSettings(nullProjects,{projects:null});
 const driveRoot=tempDir(t);writeSettings(driveRoot,{projects:{roots:['C:/']}});
 const single=tempDir(t);writeSettings(single,{projects:{roots:[{path:'only',nested:['n']}],paths:['p'],indexSkip:['x']}});
 fs.writeFileSync(path.join(custom,'mcp-config.toml'),'');
 const cases=[
  {ADE_SETTINGS_DIR:exampleDir},
  {ADE_SETTINGS_DIR:custom,ADE_PORT:'+80'},
  {ADE_SETTINGS_DIR:custom,ADE_PORT:'1.5'},
  {ADE_SETTINGS_DIR:custom,USERPROFILE:home,FIXTURE_LIB:path.join(home,'lib')},
  {ADE_SETTINGS_DIR:custom,USERPROFILE:home,FIXTURE_LIB:home,ADE_PORT:'0',ADE_RUNTIME_DIR:'relative-runtime',ADE_LIBRARY_ROOT:'~',ADE_MCP_CONFIG:'/drive-root.toml'},
  {ADE_SETTINGS_DIR:single},
  {ADE_SETTINGS_DIR:nullProjects},
  {ADE_SETTINGS_DIR:driveRoot},
  {}
 ];
 for(const extra of cases){
  const env=cleanEnv(extra);
  let expected;try{const {connections,modelsFile,defaults,routing,claudeExe,agyExe,...scriptPart}=resolveSettings({env});expected=scriptPart;}catch(error){expected={error:true};}
  const actual=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); . '${settingsScript.replace(/'/g,"''")}'; Get-AdeBlueSettings | ConvertTo-Json -Compress -Depth 6`],{env,windowsHide:true}).then(({stdout})=>JSON.parse(stdout),()=>({error:true}));
  assert.deepEqual(actual,expected,JSON.stringify(extra));
 }
});

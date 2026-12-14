import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {evaluate} from '../src/command-guard.mjs';

const here=import.meta.dirname;
const realDisk={cwd:here};
// Deleting a missing path passes, so block cases assume every path exists.
const everythingExists={cwd:here,exists:()=>true};
const encoded=text=>Buffer.from(text,'utf16le').toString('base64');

const ALLOW=[
 'git status',
 'git commit -m "rm -rf 와 git push 설명"',
 'echo "git push"',
 'git push --dry-run',
 'git restore --staged a.txt',
 'git add -- src/a.js',
 'git commit -m x',
 'rm -rf node_modules',
 'Remove-Item -Recurse -Force .\\node_modules',
 'Remove-Item -Recurse "$env:TEMP\\x"',
 'npm run build',
 'npm run deploy:staging:dry-run',
 'npx wrangler deploy --dry-run',
 'wrangler d1 execute db --remote --command "SELECT 1"',
 'Get-ChildItem | Select-Object Name',
 'git -C E:/x log --oneline',
 'git stash',
 'git stash pop',
 'git checkout main',
 'git checkout -b feature',
 'git branch -d merged',
 'git rebase main',
 'git commit --amend',
 'git commit -F - <<\'EOF\'\nrm -rf src\ngit push --force\nEOF',
 'git commit -m @\'\nRemove-Item -Recurse E:\\data\ngit push\n\'@',
 'ls # rm -rf src; git push',
 'echo \'rm -rf /\' > notes.txt',
 'git log --grep "reset --hard"',
 'rm -rf node_modules/*',
 'Remove-Item -Recurse -Force $env:TEMP\\build-*',
 'git clean -nfd',
 'git push -n origin main',
 'Remove-Item -Recurse E:\\data -WhatIf',
 'npm run deploy -- --dry-run',
 'robocopy src .next /MIR',
 `pwsh -NoProfile -File "${path.resolve(import.meta.dirname,'../scripts/to-recycle-bin.ps1').replaceAll(path.sep,'/')}" a.txt`,
 'bcdedit /enum',
 'git push --help',
 'Remove-Item -?',
 'del /?',
 'pnpm wrangler dev',
 'wrangler d1 migrations apply db --local',
 'find . -name "*.log"',
 'find node_modules -name "*.map" -delete',
 'find "$env:TEMP\\x" -type f -exec rm {} \\;',
 '$x=Get-Date',
 'Remove-Item "Env:TEST_VAR"',
 'Remove-Item Env:ANTHROPIC_*',
 'Remove-Item "Env:$name"',
 'Remove-Item -Recurse Env:TEST_*',
 'ri Variable:foo*',
 'del Alias:curl',
 'Remove-Item Microsoft.PowerShell.Core\\Environment::TEST_*',
];

const HANDOFF=[
 ['git push','외부 반영'],
 ['git push origin main','외부 반영'],
 ['git -C E:/x push','외부 반영'],
 ['git push --force','Git 이력 삭제'],
 ['git reset --hard HEAD~1','Git 이력 삭제'],
 ['git clean -fd','Git 이력 삭제'],
 ['git checkout -- src/a.js','Git 이력 삭제'],
 ['git checkout .','Git 이력 삭제'],
 ['git restore src/a.js','Git 이력 삭제'],
 ['git branch -D old','Git 이력 삭제'],
 ['git stash drop','Git 이력 삭제'],
 ['rm -rf src','폴더 삭제'],
 ['Remove-Item -Recurse -Force E:\\data','폴더 삭제'],
 ['Get-ChildItem E:\\data | Remove-Item -Recurse','폴더 삭제'],
 ['cmd /c "rd /s /q E:\\data"','폴더 삭제'],
 ['bash -c "rm -rf ~/x"','폴더 삭제'],
 ['pwsh -Command "Remove-Item -Recurse E:\\data"','폴더 삭제'],
 ['npx wrangler deploy','외부 반영'],
 ['npx wrangler@4 deploy','외부 반영'],
 ['npm run deploy','외부 반영'],
 ['npm publish','외부 반영'],
 ['gh pr merge 12','외부 반영'],
 ['shutdown /r /t 0','시스템 설정'],
 ['reg delete HKCU\\Software\\X /f','시스템 설정'],
 ['wrangler d1 execute db --remote --command "DROP TABLE t"','외부 반영'],
 ['cd E:\\x; git push','외부 반영'],
 ['git add -- a.js && git commit -m x && git push','외부 반영'],
 [`pwsh -EncodedCommand ${encoded('Remove-Item -Recurse E:\\data')}`,'폴더 삭제'],
 ['pwsh -Command @\'\nRemove-Item -Recurse -Force E:\\data\n\'@','폴더 삭제'],
 ['Get-ChildItem E:\\data | ForEach-Object { Remove-Item -Recurse $_ }','폴더 삭제'],
 ['iex "git push"','외부 반영'],
 ['wsl rm -rf /home/me/project','폴더 삭제'],
 ['find . -type d | xargs rm -rf','폴더 삭제'],
 ['rm -rf node_modules/$name','폴더 삭제'],
 ['git push origin +main','Git 이력 삭제'],
 ['Remove-Item -Recurse HKCU:\\Software\\X','시스템 설정'],
 ['robocopy src E:\\backup /MIR','폴더 삭제'],
 ['shutdown -h','시스템 설정'],
 ['git push -h','외부 반영'],
 ['pnpm wrangler deploy','외부 반영'],
 ['yarn wrangler pages deploy out','외부 반영'],
 ['wrangler d1 migrations apply db --remote','외부 반영'],
 ['find . -name "*.tmp" -delete','폴더 삭제'],
 ['find . -type f -exec rm -f {} \\;','폴더 삭제'],
 ['find src \\( -name a -o -name b \\) -delete','폴더 삭제'],
 ['find -name "*.log" -delete','폴더 삭제'],
 ['$x=Remove-Item -Recurse E:\\data','폴더 삭제'],
 ['$out=git push','외부 반영'],
 [`Remove-Item -Recurse -Force ${path.join(os.homedir(),'.codex','bin')}`,'폴더 삭제'],
];

for(const command of ALLOW)test(`allow: ${command}`,()=>{
 for(const options of [realDisk,everythingExists])assert.deepEqual(evaluate(command,options),{decision:'allow'});
});

for(const [command,rule] of HANDOFF)test(`handoff: ${command}`,()=>{
 const result=evaluate(command,everythingExists);
 assert.equal(result.decision,'handoff');
 assert.equal(result.rule,rule);
 assert.ok(result.message.startsWith(`[차단: ${rule}] 되돌릴 수 없는 명령이라 사용자가 직접 실행합니다.`),result.message);
 assert.match(result.message,/대상: \S/);
});

test('rewrite: whole-tree staging outside a temp folder',()=>{
 for(const command of ['git add .','git add -A','git commit -am "x"']){
  const result=evaluate(command,realDisk);
  assert.equal(result.decision,'rewrite',command);
  assert.equal(result.rule,'통째 스테이징');
  assert.ok(result.message.startsWith('[차단: 통째 스테이징] 스테이징할 파일을 하나씩 지정하세요: git add -- <경로…>'));
 }
});

test('rewrite: unresolvable file path names the hint',()=>{
 const result=evaluate('rm *.log',realDisk);
 assert.equal(result.decision,'rewrite');
 assert.equal(result.rule,'파일 삭제');
 assert.ok(result.message.includes('to-recycle-bin.ps1'));
 assert.ok(result.message.includes('경로를 풀어서 쓰면 임시 폴더와 빌드 폴더는 통과합니다'));
});

test('rewrite: plain file outside git once the temp exception is off',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'guard-file-'));
 try{
  const file=path.join(dir,'note.txt');
  fs.writeFileSync(file,'x');
  assert.deepEqual(evaluate(`Remove-Item "${file}"`,{cwd:here}),{decision:'allow'});
  const result=evaluate(`Remove-Item "${file}"`,{cwd:here,isTemp:()=>false});
  assert.equal(result.decision,'rewrite');
  assert.equal(result.rule,'파일 삭제');
  assert.ok(result.message.includes(`대상: Remove-Item "${file}"`));
  assert.deepEqual(evaluate(`Remove-Item "${path.join(dir,'missing.txt')}"`,{cwd:here,isTemp:()=>false}),{decision:'allow'});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('git-recoverable files: tracked and clean passes, untracked or modified is rewritten',()=>{
 const repo=fs.mkdtempSync(path.join(os.tmpdir(),'guard-repo-'));
 const git=(...args)=>{const r=spawnSync('git',['-C',repo,'-c','user.name=guard','-c','user.email=guard@example.invalid',...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);};
 try{
  fs.writeFileSync(path.join(repo,'clean.txt'),'a');
  fs.writeFileSync(path.join(repo,'changed.txt'),'a');
  git('init','-q');
  git('add','--','clean.txt','changed.txt');
  git('commit','-qm','init');
  fs.writeFileSync(path.join(repo,'untracked.txt'),'b');
  fs.writeFileSync(path.join(repo,'changed.txt'),'changed');
  const outsideTemp={cwd:repo,isTemp:()=>false};
  assert.deepEqual(evaluate('Remove-Item clean.txt',outsideTemp),{decision:'allow'});
  assert.deepEqual(evaluate('rm ./clean.txt',outsideTemp),{decision:'allow'});
  assert.equal(evaluate('rm untracked.txt',outsideTemp).decision,'rewrite');
  assert.equal(evaluate('del changed.txt',outsideTemp).decision,'rewrite');
  assert.equal(evaluate('rm clean.txt untracked.txt',outsideTemp).decision,'rewrite');
  assert.equal(evaluate('git add .',outsideTemp).decision,'rewrite');
  assert.deepEqual(evaluate('git add .',{cwd:repo}),{decision:'allow'});
  assert.deepEqual(evaluate('git reset --hard',{cwd:repo}),{decision:'allow'});
  assert.deepEqual(evaluate(`git -C "${repo}" clean -fdx`,{cwd:here}),{decision:'allow'});
  assert.deepEqual(evaluate(`cd "${repo}"; git reset --hard`,{cwd:here}),{decision:'allow'});
 }finally{fs.rmSync(repo,{recursive:true,force:true});}
});

test('build folder names pass only where git ignores them',()=>{
 const repo=fs.mkdtempSync(path.join(os.tmpdir(),'guard-ignore-'));
 const outside=fs.mkdtempSync(path.join(os.tmpdir(),'guard-outside-'));
 try{
  assert.equal(spawnSync('git',['-C',repo,'init','-q']).status,0);
  fs.writeFileSync(path.join(repo,'.gitignore'),'dist/\n');
  for(const dir of ['dist','build','src'])fs.mkdirSync(path.join(repo,dir));
  fs.writeFileSync(path.join(repo,'dist','app.js'),'x');
  fs.mkdirSync(path.join(outside,'bin'));
  const inRepo={cwd:repo,isTemp:()=>false};
  for(const command of ['Remove-Item -Recurse -Force .\\dist','rm -rf dist','rm -rf dist/*','rm -rf ./dist/*.js','robocopy src dist /MIR',`rm -rf "${path.join(repo,'dist')}"`])
   assert.deepEqual(evaluate(command,inRepo),{decision:'allow'},command);
  for(const command of ['rm -rf build','Remove-Item -Recurse build','rm -rf build/*','robocopy src build /MIR','rm -rf $x/dist']){
   const result=evaluate(command,inRepo);
   assert.equal(result.decision,'handoff',command);
   assert.equal(result.rule,'폴더 삭제');
  }
  const result=evaluate('Remove-Item -Recurse -Force bin',{cwd:outside,isTemp:()=>false});
  assert.equal(result.decision,'handoff');
  assert.equal(result.rule,'폴더 삭제');
 }finally{for(const dir of [repo,outside])fs.rmSync(dir,{recursive:true,force:true});}
});

test('temp folders pass for deletion',()=>{
 assert.deepEqual(evaluate(`rm -rf "${path.join(os.tmpdir(),'guard-x')}"`,everythingExists),{decision:'allow'});
 assert.deepEqual(evaluate('rm -rf /tmp/guard-x',everythingExists),{decision:'allow'});
 assert.equal(evaluate('Remove-Item -Recurse "$env:TEMP\\..\\x"',everythingExists).decision,'handoff');
});

test('several blocked pieces: handoff wins and every piece is listed',()=>{
 const result=evaluate('git add . && rm -rf src && git push',everythingExists);
 assert.equal(result.decision,'handoff');
 assert.equal(result.rule,'폴더 삭제, 외부 반영');
 for(const piece of ['git add .','rm -rf src','git push'])assert.ok(result.message.includes(piece),piece);
});

test('engine failure falls open',()=>{
 assert.deepEqual(evaluate('rm -rf src',{cwd:here,exists:()=>{throw new Error('boom');}}),{decision:'allow'});
});

const guard=path.join(here,'..','src','command-guard.mjs');
const runHook=input=>spawnSync(process.execPath,[guard],{input,encoding:'utf8'});

test('CLI hook: blocked command exits 2 with the message on stderr',()=>{
 const result=runHook(JSON.stringify({tool_name:'Bash',tool_input:{command:'git push'},cwd:here}));
 assert.equal(result.status,2);
 assert.match(result.stderr,/^\[차단: 외부 반영\] .*대상: git push/);
 assert.equal(result.stdout,'');
});

test('CLI hook: allowed command exits 0 silently',()=>{
 const result=runHook(JSON.stringify({tool_name:'PowerShell',tool_input:{command:'git status'},cwd:here}));
 assert.equal(result.status,0);
 assert.equal(result.stdout+result.stderr,'');
});

test('CLI hook: without a command field every string value is checked',()=>{
 const result=runHook(JSON.stringify({tool_name:'Other',tool_input:{note:'echo hi',script:'npm publish',count:3},cwd:here}));
 assert.equal(result.status,2);
 assert.match(result.stderr,/외부 반영/);
});

test('CLI hook: broken or empty input exits 0',()=>{
 for(const input of ['{not json','']){
  const result=runHook(input);
  assert.equal(result.status,0);
  assert.equal(result.stdout+result.stderr,'');
 }
});

test('CLI --check prints the verdict',()=>{
 const result=spawnSync(process.execPath,[guard,'--check','git reset --hard','--cwd',here],{encoding:'utf8'});
 assert.equal(result.status,0);
 assert.equal(JSON.parse(result.stdout).rule,'Git 이력 삭제');
});

test('mixing a PowerShell memory drive with a real file still blocks the file',()=>{
 const mixed=evaluate('Remove-Item Env:FOO, realfile.txt',everythingExists);
 assert.equal(mixed.decision,'rewrite');
 assert.equal(mixed.rule,'파일 삭제');
 const mixedRec=evaluate('Remove-Item -Recurse Env:FOO, realdir',everythingExists);
 assert.equal(mixedRec.decision,'handoff');
 assert.equal(mixedRec.rule,'폴더 삭제');
});

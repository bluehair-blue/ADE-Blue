import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {maskPaths,format,checkDiskFreeSpace,DISK_MIN_FREE_BYTES,DISK_WARN_FREE_BYTES} from '../src/doctor.mjs';

const appRoot=path.resolve(import.meta.dirname,'..');
const freePort=()=>new Promise(resolve=>{const server=net.createServer().listen(0,'127.0.0.1',()=>{const value=server.address().port;server.close(()=>resolve(value));});});
// 이 PC의 API 키나 토큰이 섞이지 않게 OS 실행에 필요한 값만 넘긴다.
function minimalEnv(extra){
 const env={};for(const key of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','HOMEDRIVE','HOMEPATH','PATHEXT','PROGRAMFILES','ProgramFiles','ProgramData','PLAYWRIGHT_BROWSERS_PATH'])if(process.env[key])env[key]=process.env[key];
 return {...env,...extra};
}
const doctor=(env,args=[])=>promisify(execFile)(process.execPath,['src/doctor.mjs',...args],{cwd:appRoot,env,windowsHide:true,timeout:110000}).then(result=>({...result,code:0}),error=>({stdout:error.stdout,stderr:error.stderr,code:error.code}));

test('the report hides the home folder in any letter case, the user name and the query of addresses',()=>{
 const masked=maskPaths('c:\\users\\kim\\a and C:/Users/Kim/b and D:\\x\\Kim: EACCES and D:\\y\\Kim\\z and https://h.test/p?key=s3cret',{home:'C:\\Users\\Kim',user:'Kim'});
 assert.equal(masked,'~\\a and ~/b and D:\\x\\<user>: EACCES and D:\\y\\<user>\\z and https://h.test/p?…');
 assert.match(format([{status:'✖',item:'연결 A',detail:'C:\\Users\\Kim\\a',fix:'고치기'}],{report:true}).split('\n')[1],/^✖ 연결 A: /);
 assert.equal(format([{status:'✖',item:'실제 요청 A',detail:'failed at https://api.test/v1?key=abc'}]),'✖ 실제 요청 A: failed at https://api.test/v1?…');
});

test('with no settings and no login the check ends 0, lists what is missing and never prints a value from .env',{timeout:120000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-doctor-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const envFile=path.join(root,'test.env');fs.writeFileSync(envFile,'MY_PRIVATE_TOKEN=do-not-print-me\n');
 const {stdout,code}=await doctor(minimalEnv({ADE_SETTINGS_DIR:path.join(root,'settings'),ADE_RUNTIME_DIR:path.join(root,'runtime'),ADE_PORT:String(await freePort()),ADE_ENV_FILE:envFile}));
 assert.equal(code,0);
 assert.match(stdout,/✖ 연결: 쓸 수 있는 연결이 없습니다\./);assert.match(stdout,/npm run login/);
 assert.match(stdout,/✔ 포트: \d+: 비어 있음/);assert.match(stdout,/! 프로젝트 폴더: 없음/);assert.match(stdout,/\.env: .*1개 이름을 읽음/);assert.match(stdout,/디스크 여유 용량:/);
 assert.equal(stdout.includes('do-not-print-me'),false);
});

test('disk free space check flags <1GiB as error, <5GiB as warning, and >=5GiB as ok, walking up to existing ancestors',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-doctor-disk-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const nested=path.join(root,'not','created','yet');
 let probed='';
 const low=checkDiskFreeSpace(nested,{statfs:dir=>{probed=dir;return {bavail:Math.floor((DISK_MIN_FREE_BYTES-1)/4096),bsize:4096};}});
 assert.equal(probed,root);assert.equal(low.status,'✖');assert.match(low.detail,/1 GiB 미만/);
 const warn=checkDiskFreeSpace(root,{statfs:()=>({bavail:Math.floor((DISK_WARN_FREE_BYTES-4096)/4096),bsize:4096})});
 assert.equal(warn.status,'!');assert.match(warn.detail,/5 GiB 미만/);
 const ok=checkDiskFreeSpace(root,{statfs:()=>({bavail:Math.ceil((DISK_WARN_FREE_BYTES*2)/4096),bsize:4096})});
 assert.equal(ok.status,'✔');
});

test('a broken settings file ends the check with 1 and names the problem, and a missing Vertex key file is named',{timeout:120000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-doctor-bad-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const settings=path.join(root,'settings');fs.mkdirSync(settings);fs.writeFileSync(path.join(settings,'settings.json'),'{"port":"abc"}');
 const broken=await doctor(minimalEnv({ADE_SETTINGS_DIR:settings,ADE_RUNTIME_DIR:path.join(root,'runtime'),ADE_ENV_FILE:path.join(root,'none.env')}));
 assert.equal(broken.code,1);assert.match(broken.stdout,/✖ 설정: .*포트/);
 fs.writeFileSync(path.join(settings,'settings.json'),JSON.stringify({projects:{roots:[path.join(root,'not-there')]}}));
 const missing=await doctor(minimalEnv({ADE_SETTINGS_DIR:settings,ADE_RUNTIME_DIR:path.join(root,'runtime'),ADE_PORT:String(await freePort()),ADE_ENV_FILE:path.join(root,'none.env'),GOOGLE_APPLICATION_CREDENTIALS:path.join(root,'no-key.json')}));
 assert.equal(missing.code,0);assert.match(missing.stdout,/✖ Vertex 키 파일: .*no-key\.json/);assert.match(missing.stdout,/! 프로젝트 폴더: .*not-there \(없음\)/);
});

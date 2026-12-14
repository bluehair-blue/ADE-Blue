// settings/.env와 ADE 폴더의 .env를 실행 환경에 더한다. 서버와 Pi 콘솔이 시작할 때 한 번 부른다.
// 같은 이름이면 settings/ 쪽이 이긴다. 이미 값이 있는 환경 변수와 파일의 빈 값은 건드리지 않는다. 값은 돌려주지 않고 이름만 돌려준다.
import fs from 'node:fs';
import path from 'node:path';
import {parseEnv} from 'node:util';
import {settingsDir} from './settings.mjs';

export const defaultEnvFile=path.resolve(import.meta.dirname,'..','.env');

// node --test로 도는 검사와 그 자식 프로세스는 사용자의 실제 키를 읽지 않는다. ADE_ENV_FILE이나 ADE_SETTINGS_DIR로 지정한 것은 읽는다.
export function envFiles(env=process.env){
 if(env.ADE_ENV_FILE)return [env.ADE_ENV_FILE];
 const dir=settingsDir(env);
 return [dir&&path.join(dir,'.env'),env.NODE_TEST_CONTEXT?null:defaultEnvFile].filter(Boolean);
}

export function loadEnvFile({env=process.env,files:targets=envFiles(env)}={}){
 const files=[],loaded=[];
 for(const target of targets){
  let text;
  try{text=fs.readFileSync(target,'utf8');}catch(error){if(error.code==='ENOENT')continue;throw error;}
  files.push(target);
  for(const [key,value] of Object.entries(parseEnv(text.replace(/^\uFEFF/,''))))if(value!==''&&!env[key]){env[key]=value;loaded.push(key);}
 }
 return {files,loaded};
}

/** .env 파일들에 비어 있지 않게 선언된 키 이름만 돌려준다(값은 반환하지 않는다). */
export function envFileKeyNames({env=process.env,files:targets=envFiles(env)}={}){
 const names=new Set();
 for(const target of targets){
  let text;
  try{text=fs.readFileSync(target,'utf8');}catch{continue;}
  for(const [key,value] of Object.entries(parseEnv(text.replace(/^\uFEFF/,''))))if(value!=='')names.add(key);
 }
 return [...names];
}

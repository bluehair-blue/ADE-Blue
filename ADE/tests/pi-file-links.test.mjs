import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {Markdown,setCapabilityOverrides,getOsc8LinkAtColumn,stripTerminalSequences} from '@earendil-works/pi-tui';
import {InteractiveMode,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {createPiFileLinks,piFileTarget,withPiFileLinks} from '../src/pi-file-links.mjs';

// Pi 콘솔이 실제로 쓰는 링크 판정. 화면은 만들지 않고 테마 메서드가 읽는 것만 준다.
const consoleLinks=(Mode,cwd)=>Object.assign(Object.create(Mode.prototype),{runtimeHost:{session:{settingsManager:SettingsManager.inMemory({}),sessionManager:SessionManager.inMemory(cwd)}}}).getMarkdownThemeWithSettings();

test('Pi renders clickable labels for Windows project files without changing message or code examples',t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'ade file links '));
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 const folder=path.join(cwd,'결과.md');
 fs.mkdirSync(folder);
 const doc=path.join(folder,'작업 #1.md');
 fs.writeFileSync(doc,'# 문서');
 const pdf=path.join(cwd,'검토.pdf');fs.writeFileSync(pdf,'');
 const png=path.join(cwd,'비교.png');fs.writeFileSync(png,'');
 const source='[문서](<결과.md/작업%20%231.md:7:3>)\n\n[폴더](결과.md)\n\n[PDF][p]\n\n`비교.png`\n\n[p]: 검토.pdf\n\n~~~md\n[폴더](결과.md)\n~~~\n\n[공식](https://example.org/a)';
 const transform=createPiFileLinks(cwd);
 const rendered=transform(source,{messageType:'assistant'});
 const codeURL='vscode://file'+pathToFileURL(doc).pathname;
 assert.equal(transform(source,{messageType:'user'}),source);
 assert.ok(rendered.includes('~~~md\n[폴더](결과.md)\n~~~'));
 assert.ok(rendered.includes('[공식](https://example.org/a)'));
 assert.equal(piFileTarget(pathToFileURL(doc).href+'#L7',cwd),codeURL+':7');
 assert.equal(piFileTarget(doc+':7:3',cwd,{literal:true}),codeURL+':7:3');
 assert.equal(piFileTarget('file://remote/share/file.md',cwd),undefined);
 assert.equal(piFileTarget('missing.md',cwd),undefined);
 // 쌍점 뒤가 줄 번호뿐인 이름은 스킴으로 보지 않는다.
 const notes=path.join(cwd,'notes.md');fs.writeFileSync(notes,'');
 assert.equal(piFileTarget('notes.md:10',cwd),'vscode://file'+pathToFileURL(notes).pathname+':10');
 assert.equal(piFileTarget('mailto:someone@example.org',cwd),undefined);
 const identity=s=>s, {resolveLink,showLinkUrls}=consoleLinks(withPiFileLinks(InteractiveMode),cwd), theme=new Proxy({resolveLink,showLinkUrls}, {get:(own,key)=>key in own?own[key]:key==='highlightCode'||key==='codeBlockIndent'?undefined:identity});
 setCapabilityOverrides({hyperlinks:true});
 t.after(()=>setCapabilityOverrides({}));
 const component=new Markdown(source,0,0,theme,undefined,{transform:s=>transform(s,{messageType:'assistant'})});
 const rows=component.render(60);
 const shellURL=file=>'file:///'+file.replaceAll('\\','/').replaceAll(' ','%20');
 for(const [label,url] of [['문서',codeURL+':7:3'],['폴더',shellURL(folder)],['PDF',shellURL(pdf)],['비교.png',shellURL(png)],['공식','https://example.org/a']]){
  const row=rows.find(row=>stripTerminalSequences(row).trim()===label);
  assert.ok(row,label);
  assert.equal(getOsc8LinkAtColumn(row,0),url);
 }
});

test('the Pi console opens the VS Code links ADE makes and keeps the ADE file rules for links outside the transform',t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'ade console links '));
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 fs.writeFileSync(path.join(cwd,'작업.md'),'');
 const own=piFileTarget('작업.md:7',cwd),pi=consoleLinks(InteractiveMode,cwd),ade=consoleLinks(withPiFileLinks(InteractiveMode),cwd);
 // Pi가 vscode 주소를 직접 받기 시작하면 이 단언이 깨진다. 그때 withPiFileLinks를 지운다.
 assert.equal(pi.resolveLink(own),undefined);
 assert.equal(ade.resolveLink(own),own);
 for(const href of ['vscode://file/'+path.join(cwd,'없음.md'),'vscode://file//host/share/a.md',own+'?windowId=_blank','vscode://file/%','vscode://command/workbench.action.terminal.new','vscode://ms-vscode.x/run','javascript:alert(1)','missing.md'])assert.equal(ade.resolveLink(href),undefined,href);
 for(const href of ['https://example.org/a','mailto:a@example.org'])assert.equal(ade.resolveLink(href),href);
 // 실행 파일은 바로 열지 않고 든 폴더를 연다. 한글 이름은 Windows Terminal이 여는 모양(풀어 쓴 글자)이어야 한다.
 fs.mkdirSync(path.join(cwd,'도구'));const tool=path.join(cwd,'도구','실행.exe');fs.writeFileSync(tool,'');fs.writeFileSync(path.join(cwd,'도구','그림.png'),'');
 for(const href of ['도구/실행.exe',pathToFileURL(tool).href]){
  assert.match(pi.resolveLink(href),/\.exe$/,'Pi만으로는 실행 파일이 바로 열린다');
  assert.equal(ade.resolveLink(href),piFileTarget('도구',cwd),href);
 }
 assert.equal(ade.resolveLink('작업.md:7'),own);
 assert.ok(ade.resolveLink('도구/그림.png').endsWith('/도구/그림.png'));
});

test('Windows resolves file links with Korean names to the original path',{skip:process.platform!=='win32'},t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'ade 파일 링크 '));
 t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 const folder=path.join(cwd,'개인 자료');fs.mkdirSync(folder);
 const image=path.join(folder,'사진 100% #2.png');fs.writeFileSync(image,'');
 const tool=path.join(folder,'실행.exe');fs.writeFileSync(tool,'');
 const links=[[piFileTarget('개인 자료',cwd),folder],[piFileTarget(pathToFileURL(image).href,cwd),image],[piFileTarget(tool,cwd,{literal:true}),folder]];
 // The same conversion ShellExecute applies when Windows Terminal opens a file: link.
 const script=`[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -Namespace Ade -Name Shell -MemberDefinition '[DllImport("shlwapi.dll",CharSet=CharSet.Unicode)] public static extern int PathCreateFromUrlW(string url,System.Text.StringBuilder path,ref uint size,uint flags);'
foreach($url in $env:ADE_LINKS -split [char]10){$path=New-Object System.Text.StringBuilder 4096;$size=[uint32]4096;[void][Ade.Shell]::PathCreateFromUrlW($url,$path,[ref]$size,0);$path.ToString()}`;
 const resolved=execFileSync('powershell.exe',['-NoProfile','-Command',script],{encoding:'utf8',env:{...process.env,ADE_LINKS:links.map(([url])=>url).join('\n')}}).trim().split(/\r?\n/);
 assert.deepEqual(resolved,links.map(([,file])=>file));
});

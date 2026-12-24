# Manual Windows desktop integration test. Only targets two uniquely named
# fixture windows and the consoles of an isolated ADE server started here. No real
# ADE worker, credentials or model requests are used. Windows open and take the
# foreground, so do not run it while working. Close your own main Pi console first:
# only one can exist per user.
param([string]$PreviewPath)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$label = "ADE Pi · 예시 프로젝트 [$PID]"
$dir = Join-Path ([IO.Path]::GetTempPath()) ('ADE-close-test-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($dir) | Out-Null
$pidFile = Join-Path $dir 'child.pid'
$fixture = Join-Path $dir 'worker.mjs'
$channel = ([uri](Join-Path $root 'src/pi-console-channel.mjs')).AbsoluteUri
$source = @'
import fs from 'node:fs';
import {watchTerminalClose} from 'CHANNEL';
const [label,pidFile]=process.argv.slice(2);
watchTerminalClose({reason:()=>'에이전트가 작업 중입니다.',quit:()=>process.exit(0)});
process.stdout.write('\x1b]0;'+label+'\x07Fixture '+process.pid+'\r\n');
fs.writeFileSync(pidFile,String(process.pid));
setTimeout(()=>process.exit(8),60000);
'@
[IO.File]::WriteAllText($fixture,$source.Replace('CHANNEL',$channel))
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PiSmokeWindow {
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string title);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd,uint msg,IntPtr wp,IntPtr lp);
 public struct Rect {public int Left,Top,Right,Bottom;}
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd,out Rect rect);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hwnd,int id);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd,uint msg,IntPtr wp,IntPtr lp);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd,System.Text.StringBuilder text,int count);
}
'@
function Wait-For($check) {
 for($i=0;$i -lt 100;$i++){ $result=& $check; if($result){return $result}; Start-Sleep -Milliseconds 90 }
 throw "Timed out: $check"
}
function Window($class,$title){$hw=[PiSmokeWindow]::FindWindow($class,$title);if ($hw -ne [IntPtr]::Zero){$hw}}
function Close-Fixture($hw){[void][PiSmokeWindow]::PostMessage($hw,0x10,[IntPtr]::Zero,[IntPtr]::Zero)}
function Front-Title {$text=New-Object Text.StringBuilder 512;[void][PiSmokeWindow]::GetWindowText([PiSmokeWindow]::GetForegroundWindow(),$text,512);$text.ToString()}
function Read-State($name){try{Get-Content -LiteralPath (Join-Path $testRuntime $name) -Raw -Encoding UTF8 -ErrorAction Stop|ConvertFrom-Json}catch{$null}}
# A default-profile shell that Terminal opened on its own: a shell under WindowsTerminal without any argument.
function Blank-Shells {
 $all=@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe' OR Name='cmd.exe' OR Name='WindowsTerminal.exe'")
 $terminals=@($all | Where-Object Name -EQ 'WindowsTerminal.exe' | ForEach-Object ProcessId)
 @($all | Where-Object {$_.Name -ne 'WindowsTerminal.exe' -and $terminals -contains $_.ParentProcessId -and $_.CommandLine -notmatch '\s[-/][A-Za-z]'} | ForEach-Object ProcessId)
}
function Wait-Front($name) {
 Wait-For {$state=Read-State $name; $state -and $state.status -eq 'ready' -and $state.windowTitlePrefix} | Out-Null
 $prefix=(Read-State $name).windowTitlePrefix
 for($i=0;$i -lt 60;$i++){if((Front-Title).StartsWith($prefix+' ')){return [PiSmokeWindow]::GetForegroundWindow()};Start-Sleep -Milliseconds 100}
 throw "NOT RUN: Windows did not give the foreground to $name ($(Front-Title)). Run again without touching the desktop."
}
function Start-Main {
 & $ps -NoLogo -NoProfile -File $launcher -AppRoot $root -Runtime $testRuntime -Server $server -Node $node | Out-Null
 if($LASTEXITCODE -ne 0){throw 'Main Pi console did not start'}
 Wait-Front 'pi-surface.json'
}
# The same request /split sends.
function Split-Pi($layout,$caller,$placement,$reason) {
 $id=$layout+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)
 $result=Invoke-RestMethod ($server+'/api/pi/surfaces') -Method Post -ContentType 'application/json' -TimeoutSec 60 -Body (@{id=$id;layout=$layout;callerSurfaceId=$caller}|ConvertTo-Json)
 if($result.placement -ne $placement -or [string]$result.placementReason -ne $reason){throw "$layout from ${caller}: placed as $($result.placement)/$($result.placementReason), expected $placement/$reason"}
 $window=Wait-Front "pi-surfaces/$id.json"
 $extra=@(Blank-Shells | Where-Object {$blankBefore -notcontains $_})
 if($extra.Count){throw "$layout from $caller opened an empty shell: $extra"}
 $script:splits++
 return @{id=$id;window=$window}
}
# Closing a window with several tabs asks inside the window first.
function Close-Pi($window,$states) {
 Close-Fixture $window
 Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
 $button=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::AutomationIdProperty,'PrimaryButton')
 for($i=0;$i -lt 120;$i++){
  $open=@($states | Where-Object {$state=Read-State $_; $state.hostPid -and (Get-Process -Id $state.hostPid -ErrorAction SilentlyContinue)})
  if(!$open.Count){return}
  if($i -ge 5){try{$confirm=[Windows.Automation.AutomationElement]::FromHandle($window).FindFirst('Descendants',$button);if($confirm){$confirm.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()}}catch{}}
  Start-Sleep -Milliseconds 100
 }
 throw "Pi consoles did not close: $open"
}
try {
 $node=(Get-Command node.exe).Source
 $env:ADE_PI_WINDOW_NAME=$label
 & wt.exe -w new new-tab --inheritEnvironment --suppressApplicationTitle --title $label $node (Join-Path $root 'src/pi-console.mjs') start $node $fixture $label $pidFile
 Wait-For {Test-Path $pidFile} | Out-Null
 $workerId=[int](Get-Content $pidFile)
 $dialogTitle=$label+' '+[char]0x00b7+' Pi '+[char]0xc885+[char]0xb8cc
 $first=Wait-For {Window 'CASCADIA_HOSTING_WINDOW_CLASS' $label}
 Close-Fixture $first
 $box=Wait-For {Window '#32770' $dialogTitle}
 if (([PiSmokeWindow]::SendMessage($box,0x400,[IntPtr]::Zero,[IntPtr]::Zero).ToInt64() -band 0xffff) -ne 7) {throw 'No is not the default'}
 if($PreviewPath){
  Add-Type -AssemblyName System.Drawing
  $r=New-Object PiSmokeWindow+Rect
  [void][PiSmokeWindow]::GetWindowRect($box,[ref]$r)
  $bmp=New-Object Drawing.Bitmap(($r.Right-$r.Left),($r.Bottom-$r.Top))
  $g=[Drawing.Graphics]::FromImage($bmp); $dc=$g.GetHdc()
  try{if(![PiSmokeWindow]::PrintWindow($box,$dc,2)){throw 'Capture failed'}}finally{$g.ReleaseHdc($dc);$g.Dispose()}
  try{$bmp.Save($PreviewPath,[Drawing.Imaging.ImageFormat]::Png)}finally{$bmp.Dispose()}
 }
 [void][PiSmokeWindow]::PostMessage([PiSmokeWindow]::GetDlgItem($box,7),0xf5,[IntPtr]::Zero,[IntPtr]::Zero)
 $second=Wait-For {Window 'CASCADIA_HOSTING_WINDOW_CLASS' $label}
 if(!(Get-Process -Id $workerId -ErrorAction SilentlyContinue)){throw 'Child did not survive close'}
 Close-Fixture $second
 $box=Wait-For {Window '#32770' $dialogTitle}
 [void][PiSmokeWindow]::PostMessage([PiSmokeWindow]::GetDlgItem($box,6),0xf5,[IntPtr]::Zero,[IntPtr]::Zero)
 Wait-For {!(Get-Process -Id $workerId -ErrorAction SilentlyContinue)} | Out-Null
 # Exercise the production PowerShell > viewer > broker > Pi startup path as
 # well, against an isolated server and runtime. No instructions are sent.
 $testRuntime=Join-Path $dir 'runtime'
 $launcher=Join-Path $root 'scripts/Start-PiSurface.ps1'
 $ps=Join-Path $PSHOME 'powershell.exe'
 $serverScript=Join-Path $dir 'server.mjs';$serverFile=Join-Path $dir 'server.url'
 [IO.Directory]::CreateDirectory((Join-Path $dir 'projects/fixture')) | Out-Null
 $serverSource=@'
import fs from 'node:fs';
const [ade,root,out]=process.argv.slice(2);
process.env.ADE_SETTINGS_DIR=ade+'/tests/fixtures/settings';
const {createApp}=await import(new URL('src/server.mjs','file:///'+ade+'/'));
const {fixtureProjects}=await import(new URL('tests/fixtures/workspace.mjs','file:///'+ade+'/'));
const app=await createApp({projects:fixtureProjects(root),runtime:root+'/runtime',port:0});
fs.writeFileSync(out,app.url);
'@
 [IO.File]::WriteAllText($serverScript,$serverSource)
 $arguments=@($serverScript,$root.Replace('\','/'),$dir.Replace('\','/'),$serverFile) | ForEach-Object {'"'+$_+'"'}
 $serverProcess=Start-Process -FilePath $node -ArgumentList $arguments -WindowStyle Hidden -PassThru
 Wait-For {Test-Path $serverFile} | Out-Null
 $server=(Get-Content -LiteralPath $serverFile -Raw).Trim()
 $mainMutex=New-Object Threading.Mutex($false,'Local\ADEPiInstructionSurface')
 try{$free=$mainMutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$free=$true}
 if($free){$mainMutex.ReleaseMutex()};$mainMutex.Dispose()
 if(!$free){throw 'NOT RUN: a main Pi console is open. Close it and run again.'}

 # /split must land in the calling window. If it cannot be confirmed a new tab is opened, never an empty shell.
 $blankBefore=@(Blank-Shells);$splits=0
 foreach($round in 'first run','closed and reopened'){
  $piWindow=Start-Main
  $right=Split-Pi 'right' 'main' 'split-current' ''
  $down=Split-Pi 'down' $right.id 'split-current' ''
  if($right.window -ne $piWindow -or $down.window -ne $piWindow){throw "$round`: a split left the calling window"}
  Close-Pi $piWindow @('pi-surface.json',"pi-surfaces/$($right.id).json","pi-surfaces/$($down.id).json")
 }
 # The caller's window is gone.
 $alone=Split-Pi 'right' 'main' 'fallback-new-tab' 'caller-not-running'
 Close-Pi $alone.window @("pi-surfaces/$($alone.id).json")
 # The caller is alive but a question like the close warning is in front of it.
 $piWindow=Start-Main
 $question='ADE split test question '+$PID
 $dialog=Start-Process -FilePath $ps -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile','-Command',('"Add-Type -AssemblyName System.Windows.Forms;[void][Windows.Forms.MessageBox]::Show(''test'','''+$question+''',''OK'',''Warning'',''Button1'',''DefaultDesktopOnly'')"'))
 Wait-For {(Front-Title) -eq $question} | Out-Null
 $behind=Split-Pi 'down' 'main' 'fallback-new-tab' 'foreground-not-terminal'
 Stop-Process -Id $dialog.Id
 $tab=Split-Pi 'tab' $behind.id 'tab-current' ''
 if($tab.window -ne $behind.window){throw 'The new tab left the calling window'}
 Close-Pi $behind.window @("pi-surfaces/$($behind.id).json","pi-surfaces/$($tab.id).json")
 Close-Pi $piWindow @('pi-surface.json')
 $piWindow=$null
 "PASS: $splits consoles opened by /split right, down and tab after a first run, a reopen, a closed caller and a dialog in front; no empty shell appeared."
 "PASS: native close warned twice; default No reopened the same child ($workerId); Yes ended it."
 } catch {
 if($testRuntime){Get-ChildItem -LiteralPath $testRuntime -Filter '*.json' -ErrorAction SilentlyContinue | ForEach-Object {Write-Output (Get-Content -LiteralPath $_.FullName -Raw)}}
 throw
} finally {
 if($workerId -and (Get-Process -Id $workerId -ErrorAction SilentlyContinue)){
  $testProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$workerId"
  if($testProcess.CommandLine.Contains($fixture)){Stop-Process -Id $workerId}
 }
 $left=Window 'CASCADIA_HOSTING_WINDOW_CLASS' $label
 if($left){Close-Fixture $left}
 if($dialog -and !$dialog.HasExited){Stop-Process -Id $dialog.Id}
 # Only the consoles recorded in this test's own runtime.
 if($testRuntime){foreach($file in @(Get-ChildItem -LiteralPath $testRuntime,(Join-Path $testRuntime 'pi-surfaces') -Filter '*.json' -ErrorAction SilentlyContinue)){
  try{$state=Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8|ConvertFrom-Json;$owner=Get-Process -Id $state.pid -ErrorAction Stop;if($owner.StartTime.ToUniversalTime().ToString('o') -eq $state.startedAt){Stop-Process -Id $state.pid,$state.hostPid -ErrorAction SilentlyContinue}}catch{}
 }}
 if($serverProcess -and !$serverProcess.HasExited){Stop-Process -Id $serverProcess.Id;$serverProcess.WaitForExit(5000)|Out-Null}
 if($testRuntime -and (Test-Path -LiteralPath $testRuntime)){
  $resolved=(Resolve-Path -LiteralPath $testRuntime).Path
  if($resolved -eq [IO.Path]::Combine([IO.Path]::GetFullPath($dir),'runtime') -and (Split-Path -Leaf $dir) -match '^ADE-close-test-[0-9a-f]{32}$'){Remove-Item -LiteralPath $resolved -Recurse -Force}
 }
 foreach($file in @($fixture,$pidFile,$serverScript,$serverFile)){if($file -and (Test-Path -LiteralPath $file)){Remove-Item -LiteralPath $file}}
 $projects=Join-Path $dir 'projects';if(Test-Path -LiteralPath $projects){Remove-Item -LiteralPath $projects -Recurse -Force}
 if(!(Get-ChildItem -LiteralPath $dir)){Remove-Item -LiteralPath $dir}
}

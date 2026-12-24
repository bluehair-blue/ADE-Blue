param(
 [Parameter(Mandatory=$true)][string]$AppRoot,
 [Parameter(Mandatory=$true)][string]$Runtime,
 [Parameter(Mandatory=$true)][string]$Server,
 [Parameter(Mandatory=$true)][string]$Node,
 [string]$Project,
 [ValidatePattern('^[a-f0-9]{64}$')][string]$ResumeKey,
 [string]$Provider,
 [string]$Model,
 [ValidateSet('off','minimal','low','medium','high','xhigh','max')][string]$Thinking,
 [ValidatePattern('^[a-zA-Z0-9_-]{1,64}$')][string]$SurfaceId,
 [ValidateSet('right','down','tab')][string]$Layout = 'tab',
 [string]$Label,
 [string]$LaunchToken,
 [ValidatePattern('^[a-zA-Z0-9_-]{1,64}$')][string]$CallerSurfaceId,
 [switch]$Focus,
 [switch]$Terminal,
 [switch]$GuardHost,
 [switch]$Check
)
$ErrorActionPreference = 'Stop'
$surfaceFile = Join-Path $Runtime 'pi-surface.json'
if ($SurfaceId -eq 'main') { throw 'main is reserved for the legacy surface.' }
if ($SurfaceId) { $surfaceFile = Join-Path (Join-Path $Runtime 'pi-surfaces') ($SurfaceId + '.json') }
$hashProvider = [Security.Cryptography.SHA256]::Create()
$runtimeHash = ([BitConverter]::ToString($hashProvider.ComputeHash([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($Runtime).ToLowerInvariant())))).Replace('-','').Substring(0,16)
$hashProvider.Dispose()
$windowName = 'ADEWorkspace-' + $runtimeHash
$mutexSuffix = if ($SurfaceId) { '-' + $runtimeHash + '-' + $SurfaceId } else { '' }
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Read-Surface {
 try { return (Get-Content -LiteralPath $surfaceFile -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}
function Write-Surface($value) {
 [IO.Directory]::CreateDirectory((Split-Path -Parent $surfaceFile)) | Out-Null
 $temporary = $surfaceFile + '.' + $PID + '.tmp'
 [IO.File]::WriteAllText($temporary,($value | ConvertTo-Json -Depth 8),$utf8)
 Move-Item -LiteralPath $temporary -Destination $surfaceFile -Force
}
function Is-SurfaceAlive($value) {
 if (!$value -or !$value.pid -or !$value.startedAt) { return $false }
 try {
  $owner = Get-Process -Id $value.pid -ErrorAction Stop
  return ($owner.StartTime.ToUniversalTime().ToString('o') -eq $value.startedAt)
 } catch { return $false }
}
function Get-Health {
 try { return Invoke-RestMethod -Uri ($Server + '/api/health') -TimeoutSec 2 } catch { return $null }
}
function Require-Compatible($health) {
 if ($health.service -ne 'project-ade') { throw 'The configured port belongs to another service.' }
 if (!$health.externalBridge) { throw 'ADE_SERVER_UPDATE_REQUIRED: the running ADE server predates Pi support. Stop the idle ADE server and start it again with start.cmd; existing sessions are preserved. No process was stopped.' }
}
function Quote-Argument([string]$value) { return '"' + ($value -replace '(\\*)"','$1$1\"' -replace '(\\+)$','$1$1') + '"' }
function Select-TerminalTab([string[]]$prefixes) {
 $valid = @($prefixes | Where-Object { $_ -and $_.Trim().Length -gt 0 })
 if ($valid.Count -eq 0) { return [IntPtr]::Zero }
 $ps = $null
 $completed = $false
 try {
  $ps = [PowerShell]::Create()
  [void]$ps.AddScript({
   param($targets)
   try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction Stop
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'CASCADIA_HOSTING_WINDOW_CLASS')
    $tabCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
    foreach ($w in $wins) {
     $tabs = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
     foreach ($t in $tabs) {
      $name = [string]$t.Current.Name
      foreach ($prefix in $targets) {
       if ($name -eq $prefix -or $name.StartsWith($prefix + ' ')) {
        try {
         $pattern = $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
         $pattern.Select()
        } catch {}
        return [long]$w.Current.NativeWindowHandle
       }
      }
     }
    }
   } catch {}
   return [long]0
  }).AddArgument($valid)
  $async = $ps.BeginInvoke()
  if ($async.AsyncWaitHandle.WaitOne(2500)) {
   $completed = $true
   $res = $ps.EndInvoke($async)
   if ($res -and $res.Count -gt 0 -and [long]$res[0] -ne 0) { return [IntPtr][long]$res[0] }
  } else {
   try { [void]$ps.BeginStop($null, $null) } catch {}
  }
 } catch {} finally {
  if ($completed -and $ps) { try { $ps.Dispose() } catch {} }
 }
 return [IntPtr]::Zero
}
function Initialize-WindowApi {
 if ('AdePiWindow' -as [type]) { return }
 Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AdePiWindow {
 public delegate bool WindowEnumerator(IntPtr window, IntPtr parameter);
 [DllImport("user32.dll")] public static extern bool EnumWindows(WindowEnumerator callback, IntPtr parameter);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, System.Text.StringBuilder title, int count);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
 [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int count);
 public static IntPtr TerminalWindowOf(uint processId) {
  IntPtr result=IntPtr.Zero;
  EnumWindows((window,parameter)=>{uint owner;GetWindowThreadProcessId(window,out owner);var name=new System.Text.StringBuilder(128);GetClassName(window,name,128);if(owner==processId&&name.ToString()=="CASCADIA_HOSTING_WINDOW_CLASS"){result=window;return false;}return true;},IntPtr.Zero);
  return result;
 }
 public static IntPtr VisiblePiWindow(string prefix) {
  IntPtr result=IntPtr.Zero;
  EnumWindows((window,parameter)=>{var title=new System.Text.StringBuilder(512);GetWindowText(window,title,512);if(IsWindowVisible(window)&&title.ToString().Contains(prefix)){result=window;return false;}return true;},IntPtr.Zero);
  return result;
 }
}
'@
}
function Get-ForegroundSurfaceWindow {
 Initialize-WindowApi
 $handle=[AdePiWindow]::GetForegroundWindow()
 $class=New-Object System.Text.StringBuilder 128; $title=New-Object System.Text.StringBuilder 512
 [void][AdePiWindow]::GetClassName($handle,$class,128); [void][AdePiWindow]::GetWindowText($handle,$title,512)
 return [pscustomobject]@{className=$class.ToString();title=$title.ToString()}
}
function Test-PiWindowTitle([string]$title,[string]$prefix) {
 return ($title -ceq $prefix -or $title.StartsWith($prefix+' ',[StringComparison]::Ordinal))
}
# SW_RESTORE would take a maximized window back to its normal size, so it is only for minimized ones.
# Windows may refuse the foreground and flash the taskbar button instead. Report what actually happened.
function Show-SurfaceWindow($window) {
 $command=if ([AdePiWindow]::IsIconic($window)) { 9 } else { 5 }
 [void][AdePiWindow]::ShowWindowAsync($window,$command)
 [void][AdePiWindow]::SetForegroundWindow($window)
 for ($i=0; $i -lt 10; $i++) {
  if ([AdePiWindow]::GetForegroundWindow() -eq $window) { return $true }
  Start-Sleep -Milliseconds 50
 }
 return $false
}
# Returns whether the window ended up in front.
function Focus-Surface($value) {
 if (!(Is-SurfaceAlive $value)) { return $false }
 Initialize-WindowApi
 $tabPrefixes = @()
 if ($value.windowTitlePrefix) { $tabPrefixes += [string]$value.windowTitlePrefix }
 if ($value.id) { $tabPrefixes += ('ADE Pi - ' + [string]$value.id) }
 $window = Select-TerminalTab $tabPrefixes
 if ($window -eq [IntPtr]::Zero -and $value.windowHandle) { $window = [IntPtr][long]$value.windowHandle }
 if (($window -eq [IntPtr]::Zero -or ![AdePiWindow]::IsWindowVisible($window)) -and $value.windowTitlePrefix) { $window = [AdePiWindow]::VisiblePiWindow([string]$value.windowTitlePrefix) }
 if (($window -eq [IntPtr]::Zero -or ![AdePiWindow]::IsWindowVisible($window)) -and $value.windowName) {
  foreach ($peerPath in (Get-ChildItem -LiteralPath (Join-Path $Runtime 'pi-surfaces') -Filter '*.json')) {
   try {
    $peer=Get-Content -LiteralPath $peerPath.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($peer.windowName -eq $value.windowName -and (Is-SurfaceAlive $peer)) {
     $prefix=if ($peer.windowTitlePrefix) { [string]$peer.windowTitlePrefix } else { 'ADE Pi - '+$peer.id }
     $candidate=[AdePiWindow]::VisiblePiWindow($prefix)
     if ($candidate -ne [IntPtr]::Zero) { $window=$candidate; break }
    }
   } catch { }
  }
 }
 if ($window -eq [IntPtr]::Zero) { $window = (Get-Process -Id $value.pid).MainWindowHandle }
 if (($window -eq [IntPtr]::Zero -or ![AdePiWindow]::IsWindowVisible($window)) -and $value.consoleId -match '^[a-f0-9]{32}$') {
  # A viewer may already be attached in a terminal window that is hidden. Another viewer would be refused, so show that window instead.
  $attached=Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match ('pi-console\.mjs"?\s+attach\s+'+$value.consoleId) } | Select-Object -First 1
  if ($attached) {
   $hidden=[AdePiWindow]::TerminalWindowOf([uint32]$attached.ParentProcessId)
   if ($hidden -ne [IntPtr]::Zero) { return (Show-SurfaceWindow $hidden) }
  }
  $wt=Get-Command wt.exe -ErrorAction SilentlyContinue
  $viewer=@((Quote-Argument $Node),(Quote-Argument (Join-Path $AppRoot 'src/pi-console.mjs')),'attach',[string]$value.consoleId)
  if ($wt) { $where=if ($value.windowName){[string]$value.windowName}else{'new'}; Start-Process -FilePath $wt.Source -ArgumentList (@('-w',$where,'new-tab','--title','"ADE Pi"')+$viewer) -WindowStyle Normal }
  else { Start-Process -FilePath $Node -ArgumentList ($viewer[1..3]) -WindowStyle Normal }
  for ($i=0; $i -lt 30; $i++) {
   $front=Get-ForegroundSurfaceWindow
   if ($value.windowTitlePrefix) { if (Test-PiWindowTitle $front.title ([string]$value.windowTitlePrefix)) { return $true } }
   elseif ($front.className -eq 'CASCADIA_HOSTING_WINDOW_CLASS') { return $true }
   Start-Sleep -Milliseconds 100
  }
  return $false
 }
 if ($window -eq [IntPtr]::Zero -or ![AdePiWindow]::IsWindowVisible($window)) { throw 'The live Pi window could not be located. Select its Windows Terminal window manually.' }
 return (Show-SurfaceWindow $window)
}

# '-w 0' means the most recently used Terminal window. It is only the caller's window when the caller is alive and
# its tab is in front. Returns why that could not be confirmed, or an empty string.
function Get-CallerProblem {
 if (!$CallerSurfaceId) { return 'caller-unspecified' }
 $callerFile=if ($CallerSurfaceId -eq 'main') { Join-Path $Runtime 'pi-surface.json' } else { Join-Path (Join-Path $Runtime 'pi-surfaces') ($CallerSurfaceId+'.json') }
 try { $caller=Get-Content -LiteralPath $callerFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json } catch { return 'caller-not-running' }
 if (!(Is-SurfaceAlive $caller)) { return 'caller-not-running' }
 if (!$caller.windowTitlePrefix) { return 'caller-title-unknown' }
 $front=Get-ForegroundSurfaceWindow
 if ($front.className -ne 'CASCADIA_HOSTING_WINDOW_CLASS') { return 'foreground-not-terminal' }
 if (!(Test-PiWindowTitle $front.title ([string]$caller.windowTitlePrefix))) { return 'foreground-other-window' }
 return ''
}
function Start-ManagedTerminal($terminalArguments) {
  $terminalArguments += @('-SurfaceId',(Quote-Argument $SurfaceId),'-Layout',$Layout)
  if ($Label) { $terminalArguments += @('-Label',(Quote-Argument $Label)) }
  $wt = Get-Command wt.exe -ErrorAction Stop
  $script:windowMutex = New-Object System.Threading.Mutex($false,('Local\ADEPiTerminalWindow-'+$runtimeHash))
  try { $script:windowOwned=$windowMutex.WaitOne(15000) } catch [System.Threading.AbandonedMutexException] { $script:windowOwned=$true }
  if (!$windowOwned) { throw 'Another managed terminal launch is still in progress.' }
  # Never send split-pane to a named window. When no window has that name, Terminal opens one with the default
  # profile (an empty PowerShell) and splits that instead. new-tab opens only the requested command.
  $problem=Get-CallerProblem
  $target=if ($problem) { Quote-Argument $windowName } else { '0' }
  $paneArguments=@(if ($problem -or $Layout -eq 'tab') { @('new-tab') } elseif ($Layout -eq 'right') { @('split-pane','-V') } else { @('split-pane','-H') })
  $placement=if ($problem) { 'fallback-new-tab' } elseif ($Layout -eq 'tab') { 'tab-current' } else { 'split-current' }
  # The new terminal copies these from the receipt when it takes over the state file, so they are written first.
  $receipt=Read-Surface
  $receipt | Add-Member -NotePropertyName placement -NotePropertyValue $placement -Force
  $receipt | Add-Member -NotePropertyName placementReason -NotePropertyValue $problem -Force
  Write-Surface $receipt
  $paneArguments += @('--title',(Quote-Argument ('ADE Pi - '+$SurfaceId)),(Quote-Argument (Join-Path $PSHOME 'powershell.exe'))) + $terminalArguments
  return Start-Process -FilePath $wt.Source -ArgumentList (@('-w',$target)+$paneArguments) -WorkingDirectory $AppRoot -WindowStyle Normal -PassThru
}

if ($Terminal) {
 if (!$GuardHost) {
  $params=@('-NoLogo','-NoProfile','-File',$PSCommandPath,'-Terminal','-GuardHost','-AppRoot',$AppRoot,'-Runtime',$Runtime,'-Server',$Server,'-Node',$Node,'-Layout',$Layout)
  foreach ($name in @('SurfaceId','Project','ResumeKey','Provider','Model','Thinking','Label','LaunchToken')) { if ($PSBoundParameters[$name]) { $params+=@(('-'+$name),[string]$PSBoundParameters[$name]) } }
  if ($SurfaceId) { $env:ADE_PI_WINDOW_NAME=$windowName } else { Remove-Item Env:ADE_PI_WINDOW_NAME -ErrorAction SilentlyContinue }
  & $Node (Join-Path $AppRoot 'src/pi-console.mjs') start (Join-Path $PSHOME 'powershell.exe') @params
  exit $LASTEXITCODE
 }
 $ownerMutex = New-Object System.Threading.Mutex($false,('Local\ADEPiInstructionSurface'+$mutexSuffix))
 $owned = $false
 try {
  try { $owned = $ownerMutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
  if (!$owned) { [void](Focus-Surface (Read-Surface)); exit 0 }
  $Host.UI.RawUI.WindowTitle = if ($SurfaceId) { 'ADE Pi - '+$SurfaceId } else { 'ADE Pi' }
  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AdePiConsole { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'
  $previousSurface=Read-Surface
  $pendingNewInstruction=[bool]($Project -and $previousSurface.projectId -eq $Project -and $previousSurface.awaitingNewInstruction)
  $record = [ordered]@{pid=$PID;startedAt=(Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o');windowHandle=[AdePiConsole]::GetConsoleWindow().ToInt64();status='starting';projectId=$Project;monitorUrl=($Server+'/monitor.html?follow=pi');server=$Server;awaitingNewInstruction=$pendingNewInstruction}
  if ($ResumeKey) { $record.resumeKey=$ResumeKey }
  if ($env:ADE_PI_CONSOLE_ID) { $record.consoleId=$env:ADE_PI_CONSOLE_ID }
  if ($Provider) { $record.provider=$Provider }; if ($Model) { $record.model=$Model }; if ($Thinking) { $record.thinkingLevel=$Thinking }
  if (!$SurfaceId -and $LaunchToken) { $record.terminalLaunchId=$LaunchToken; $record.wtSession=$env:WT_SESSION }
  if ($SurfaceId) {
   $record.id=$SurfaceId; $record.layout=$Layout; $record.label=$Label; $record.windowName=$windowName
   $record.launchAttemptedAt=$previousSurface.launchAttemptedAt; $record.wtSession=$env:WT_SESSION; $record.createdAt=$previousSurface.createdAt; $record.launchToken=$previousSurface.launchToken
   $record.placement=$previousSurface.placement; $record.placementReason=$previousSurface.placementReason
  }
  Write-Surface $record
  $hostArguments = @((Join-Path $AppRoot 'src\pi-cli.mjs'),'--server',$Server,'--runtime',$Runtime,'--surface-state',$surfaceFile)
  if ($SurfaceId) { $hostArguments += @('--surface-id',$SurfaceId) }
  if ($Project) { $hostArguments += @('--project',$Project) }
  if ($ResumeKey) { $hostArguments += @('--resume-key',$ResumeKey) }
  if ($Provider) { $hostArguments += @('--provider',$Provider) }
  if ($Model) { $hostArguments += @('--model',$Model) }
  if ($Thinking) { $hostArguments += @('--thinking',$Thinking) }
  Set-Location -LiteralPath $AppRoot
  & $Node @hostArguments
  if ($LASTEXITCODE -ne 0) { throw ('Pi exited with code '+$LASTEXITCODE+'. Review the error above.') }
 } catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  $record = Read-Surface
  if ($record -and $record.pid -eq $PID) { $record.status='error'; $record | Add-Member -NotePropertyName error -NotePropertyValue $_.Exception.Message -Force; Write-Surface $record }
  Read-Host 'Press Enter to close this terminal' | Out-Null
 } finally {
  if ($owned) {
   $record = Read-Surface
   if ($record -and $record.pid -eq $PID -and $record.status -ne 'error') { $record.status='closed'; Write-Surface $record }
   $ownerMutex.ReleaseMutex()
  }
  $ownerMutex.Dispose()
 }
 exit
}

$launchMutex = New-Object System.Threading.Mutex($false,('Local\ADEPiSurfaceLaunch'+$mutexSuffix))
$windowMutex = $null; $windowOwned = $false
$launchOwned = $false
try {
 try { $launchOwned = $launchMutex.WaitOne(15000) } catch [System.Threading.AbandonedMutexException] { $launchOwned = $true }
 if (!$launchOwned) { throw 'Another Pi launch is still in progress.' }
 if ($Focus) {
  $existing = Read-Surface
  if (!(Is-SurfaceAlive $existing)) { throw 'Surface is closed or launch is unconfirmed. No new terminal was started.' }
  $existing | Add-Member -NotePropertyName focused -NotePropertyValue ([bool](Focus-Surface $existing)) -Force
  $existing | ConvertTo-Json -Depth 8
  exit 0
 }
 $health = Get-Health
 if ($Check) { if (!$health) { throw 'ADE server is not running.' }; Require-Compatible $health; @{ready=$true;server=$Server;surface=(Read-Surface)} | ConvertTo-Json -Depth 8; exit 0 }
 $existing = Read-Surface
 if (Is-SurfaceAlive $existing) {
  if ($existing.status -eq 'error') { [void](Focus-Surface $existing); throw $existing.error }
  $existing | Add-Member -NotePropertyName focused -NotePropertyValue ([bool](Focus-Surface $existing)) -Force
  $existing | ConvertTo-Json -Depth 8
  exit 0
 }
 if ($SurfaceId) {
  if ($existing) {
   if (!$LaunchToken -or $existing.launchToken -ne $LaunchToken -or $existing.launchAttemptedAt) { $existing | ConvertTo-Json -Depth 8; exit 0 }
  } else { $existing = [pscustomobject]@{id=$SurfaceId;layout=$Layout;label=$Label;status='launching';createdAt=[DateTime]::UtcNow.ToString('o');launchToken=$LaunchToken} }
  $existing | Add-Member -NotePropertyName launchAttemptedAt -NotePropertyValue ([DateTime]::UtcNow.ToString('o')) -Force
  Write-Surface $existing
 }
 if ($health) { Require-Compatible $health }
 else {
  $uri = [Uri]$Server
  $listener = Get-NetTCPConnection -LocalPort $uri.Port -State Listen -ErrorAction SilentlyContinue
  if ($listener) { throw 'The ADE port is occupied but not responding. No process was stopped.' }
  [IO.Directory]::CreateDirectory($Runtime) | Out-Null
  $env:ADE_RUNTIME_DIR = $Runtime; $env:ADE_PORT = [string]$uri.Port
  $service = Start-Process -FilePath $Node -ArgumentList @((Quote-Argument (Join-Path $AppRoot 'src\server.mjs'))) -WorkingDirectory $AppRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $Runtime 'server.stdout.log') -RedirectStandardError (Join-Path $Runtime 'server.stderr.log')
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while (!$health -and [DateTime]::UtcNow -lt $deadline) {
   if ($service.HasExited) { throw 'ADE server stopped during startup. See server.stderr.log.' }
   Start-Sleep -Milliseconds 250; $health = Get-Health
  }
  if (!$health) { throw 'ADE startup timed out. Check the server before retrying.' }
  Require-Compatible $health
 }
 $terminalArguments = @('-NoLogo','-NoProfile','-File',(Quote-Argument $PSCommandPath),'-Terminal','-AppRoot',(Quote-Argument $AppRoot),'-Runtime',(Quote-Argument $Runtime),'-Server',(Quote-Argument $Server),'-Node',(Quote-Argument $Node))
 if ($Project) { $terminalArguments += @('-Project',(Quote-Argument $Project)) }
 if ($ResumeKey) { $terminalArguments += @('-ResumeKey',(Quote-Argument $ResumeKey)) }
 if ($Provider) { $terminalArguments += @('-Provider',(Quote-Argument $Provider)) }
 if ($Model) { $terminalArguments += @('-Model',(Quote-Argument $Model)) }
 if ($Thinking) { $terminalArguments += @('-Thinking',(Quote-Argument $Thinking)) }
 $terminalProcess = if ($SurfaceId) { Start-ManagedTerminal $terminalArguments } else {
  $wtApp = Get-Command wt.exe -ErrorAction SilentlyContinue
  $mainLaunchId = [Guid]::NewGuid().ToString('N')
  $terminalArguments += @('-LaunchToken',$mainLaunchId)
  if ($wtApp) {
   # wt.exe may exit after handing off to the terminal. Match the new shell's
   # lease instead of treating the launcher's PID as the terminal owner.
   $pane = @('-w','new','new-tab','--title','"ADE Pi"',(Quote-Argument (Join-Path $PSHOME 'powershell.exe')))
   Start-Process -FilePath $wtApp.Source -ArgumentList ($pane + $terminalArguments) -WorkingDirectory $AppRoot -WindowStyle Normal -PassThru
  } else {
   Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $terminalArguments -WorkingDirectory $AppRoot -WindowStyle Normal -PassThru
  }
 }
 $deadline = [DateTime]::UtcNow.AddSeconds(12)
 do {
  Start-Sleep -Milliseconds 150; $surface = Read-Surface
  $isMainOwner = !$SurfaceId -and $(if ($mainLaunchId) { $surface.terminalLaunchId -eq $mainLaunchId } else { $surface.pid -eq $terminalProcess.Id })
  if ((Is-SurfaceAlive $surface) -and (($SurfaceId -and $surface.id -eq $SurfaceId) -or $isMainOwner)) { $surface | ConvertTo-Json -Depth 8; exit 0 }
  if (!$SurfaceId -and !$mainLaunchId -and $terminalProcess.HasExited) { throw 'Pi terminal exited before startup completed.' }
 } while ([DateTime]::UtcNow -lt $deadline)
 throw 'Pi terminal launch timed out. Check the existing terminal before retrying.'
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
finally { if ($windowOwned) { $windowMutex.ReleaseMutex() }; if ($windowMutex) { $windowMutex.Dispose() }; if ($launchOwned) { $launchMutex.ReleaseMutex() }; $launchMutex.Dispose() }

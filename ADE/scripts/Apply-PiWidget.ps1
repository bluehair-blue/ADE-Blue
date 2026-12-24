param([switch]$Apply, [int]$ExpectedPid = 0)
$ErrorActionPreference='Stop'
$adeRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$widgetRoot=[IO.Path]::GetFullPath((Join-Path $adeRoot '..'))
. (Join-Path $widgetRoot 'Settings.ps1')
$settings=Get-AdeBlueSettings
$widgetExe=Join-Path $widgetRoot 'app\AdeBlue.exe'
$configFile=Join-Path $widgetRoot 'data\ade-integration.json'
$launcher=Join-Path $adeRoot 'start-pi.cmd'
foreach($file in @($widgetExe,$configFile,$launcher)){if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw ('Missing current file: '+$file)}}
$config=Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
$runtime=$settings.runtimeDir
$url='http://127.0.0.1:'+$settings.port
if(!$config.runtimeDir -or [IO.Path]::GetFullPath($config.runtimeDir) -ne $runtime){throw 'The widget must use the existing ADE runtime directory.'}
if(!$config.enabled -or [IO.Path]::GetFullPath($config.appRoot) -ne $adeRoot -or [IO.Path]::GetFullPath($config.launcher) -ne $launcher -or $config.monitorUrl -ne ($url+'/monitor.html')){throw 'Current widget integration does not match this ADE installation. No files or processes were changed.'}
$task=Get-ScheduledTask -TaskName 'ADE Blue Widget' -ErrorAction Stop
if(@($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -ne $widgetExe -or $task.Actions[0].WorkingDirectory -ne $widgetRoot){throw 'The scheduled widget task does not point to the current application.'}
$widgets=@(Get-CimInstance Win32_Process -Filter "Name = 'AdeBlue.exe'" | Where-Object {$_.ExecutablePath -eq $widgetExe})
if($widgets.Count -ne 1){throw 'Expected one running current ADE Blue widget. Start it before opening Pi and ADE.'}
if($ExpectedPid -and $widgets[0].ProcessId -ne $ExpectedPid){throw 'The current widget does not match ExpectedPid.'}
$health=$null
try{$health=Invoke-RestMethod ($url+'/api/health') -TimeoutSec 2}catch{}
if($health -and ($health.service -ne 'project-ade' -or !$health.externalBridge)){throw 'The ADE service is incompatible. Nothing was stopped or replaced.'}
if(!$health -and (Get-NetTCPConnection -LocalPort $settings.port -State Listen -ErrorAction SilentlyContinue)){throw 'The ADE port is occupied but not responding. Nothing was stopped.'}
$plan=[ordered]@{appRoot=$adeRoot;widget=$widgetExe;widgetPid=$widgets[0].ProcessId;serverReady=[bool]$health;action='Open Pi and ADE using the current widget and existing configuration';filesReplaced=$false;workersTouched=$false;apply=[bool]$Apply}
if(!$Apply){$plan | ConvertTo-Json;exit 0}
$signal=Start-Process -FilePath $widgetExe -ArgumentList '--monitor' -WorkingDirectory $widgetRoot -WindowStyle Hidden -Wait -PassThru
if($signal.ExitCode -ne 0){throw "The widget open request failed ($($signal.ExitCode)). Check the existing widget before retrying."}
$plan | ConvertTo-Json

param([switch]$Apply)
$ErrorActionPreference='Stop'
$adeRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $adeRoot '..\Settings.ps1')
$settings=Get-AdeBlueSettings
$runtime=$settings.runtimeDir
$port=$settings.port
$url='http://127.0.0.1:'+$port
$node=(Get-Command node.exe -ErrorAction Stop).Source
function Read-Health {try{return Invoke-RestMethod ($url+'/api/health') -TimeoutSec 2}catch{return $null}}
# Match the accepted loopback socket to its owner. Some Windows builds omit
# the Listen state even when the endpoint is accepting requests.
function Get-AdeSocketOwner {
 $client=[Net.Sockets.TcpClient]::new()
 try {
  try{$client.Connect('127.0.0.1',$port)}catch [Net.Sockets.SocketException]{
   if($_.Exception.SocketErrorCode -eq 'ConnectionRefused'){return $null}
   throw
  }
  $socket=@(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -RemoteAddress '127.0.0.1' -RemotePort $client.Client.LocalEndPoint.Port -ErrorAction Stop)
  if($socket.Count -ne 1 -or !$socket[0].OwningProcess){throw 'Cannot verify the ADE socket owner.'}
  return $socket[0].OwningProcess
 } finally {$client.Dispose()}
}
$health=Read-Health
$recordFile=Join-Path $runtime 'server-process.json'
$prior=$null
if($health){
 if($health.service -ne 'project-ade'){throw 'Another service occupies the configured port. Nothing was changed.'}
 if(!$health.idleStop){throw 'This old server has no normal stop endpoint. Use the documented legacy update procedure.'}
 $state=Invoke-RestMethod ($url+'/api/state') -TimeoutSec 5
 . (Join-Path $PSScriptRoot 'PiWidget.Deployment.ps1')
 Assert-AdeIdle $state
 if(@($state.workers | Where-Object {$_.externalConnected}).Count){throw 'A Pi session is attached. Finish its work and close Pi before restarting; no session was stopped.'}
 $surfaces=Invoke-RestMethod ($url+'/api/pi/surfaces') -TimeoutSec 5
 $openPi=@($surfaces.surfaces | Where-Object {$_.alive -or $_.status -eq 'launching'}).Count
 if($Apply -and $openPi){throw 'Close open Pi windows normally before restarting. The current server is still running.'}
 $record=Get-Content -LiteralPath $recordFile -Raw -Encoding UTF8 | ConvertFrom-Json
 $owner=Get-AdeSocketOwner
 $prior=Get-Process -Id $record.pid -ErrorAction Stop
 if($record.root -ne $adeRoot -or $owner -ne $record.pid -or $prior.Path -ne $node){throw 'Server identity check failed. Nothing was changed.'}
}elseif(Get-AdeSocketOwner){throw 'The port is occupied but not responding. Nothing was stopped.'}
if(!$Apply){@{apply=$false;url=$url;currentVersion=$health.version;normalStop=[bool]$health.idleStop;target=$adeRoot;openPiWindows=[int]$openPi;processId=if($prior){$prior.Id}else{$null}} | ConvertTo-Json;exit 0}
if($health){
 $backup=Join-Path $runtime ('backups\standalone-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))
 New-Item -ItemType Directory -Path $backup | Out-Null
 foreach($name in @('state.json','events.jsonl','server-process.json')){if(Test-Path -LiteralPath (Join-Path $runtime $name)){Copy-Item -LiteralPath (Join-Path $runtime $name) -Destination $backup}}
 # The service itself atomically rejects active tasks, tools, launches and Pi leases.
 $stopped=Invoke-RestMethod ($url+'/api/service/stop') -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 10
 if(!$stopped.stopping){throw 'Normal stop was not acknowledged. No replacement started.'}
 if(!$prior.WaitForExit(20000)){throw 'The old server has not exited. No process was killed and no replacement started.'}
 # Copy the matching archive only after the writer has stopped normally.
 foreach($name in @('ade.sqlite','ade.sqlite-wal','ade.sqlite-shm','state.json','events.jsonl','history.sqlite','sessions.json','session-seen.json')){if(Test-Path -LiteralPath (Join-Path $runtime $name)){Copy-Item -LiteralPath (Join-Path $runtime $name) -Destination $backup -Force}}
 foreach($name in @('intakes','intake-drafts')){if(Test-Path -LiteralPath (Join-Path $runtime $name)){Copy-Item -LiteralPath (Join-Path $runtime $name) -Destination $backup -Recurse -Force}}
}elseif((Test-Path -LiteralPath (Join-Path $runtime 'ade.sqlite')) -or (Test-Path -LiteralPath (Join-Path $runtime 'state.json'))){
 $backup=Join-Path $runtime ('backups\offline-upgrade-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))
 New-Item -ItemType Directory -Path $backup | Out-Null
 foreach($name in @('ade.sqlite','ade.sqlite-wal','ade.sqlite-shm','state.json','events.jsonl','server-process.json','history.sqlite','sessions.json','session-seen.json','pi-surface.json')){if(Test-Path -LiteralPath (Join-Path $runtime $name)){Copy-Item -LiteralPath (Join-Path $runtime $name) -Destination $backup}}
}
if(Get-AdeSocketOwner){throw 'The port is still in use. No replacement started.'}
[IO.Directory]::CreateDirectory($runtime) | Out-Null
$env:ADE_RUNTIME_DIR=$runtime;$env:ADE_PORT=[string]$port
$server=Start-Process -FilePath $node -ArgumentList 'src/server.mjs' -WorkingDirectory $adeRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtime 'server-independent.stdout.log') -RedirectStandardError (Join-Path $runtime 'server-independent.stderr.log')
$deadline=[DateTime]::UtcNow.AddSeconds(20);$health=$null
while(!$health -and [DateTime]::UtcNow -lt $deadline){if($server.HasExited){throw 'ADE startup failed. Read server-independent.stderr.log.'};Start-Sleep -Milliseconds 250;$health=Read-Health}
if(!$health.standaloneRuntime){throw 'Independent ADE did not become ready. Inspect the existing process and log before retrying.'}
@{applied=$true;version=$health.version;standaloneRuntime=$health.standaloneRuntime;pid=$server.Id;url=$url;backup=$backup} | ConvertTo-Json

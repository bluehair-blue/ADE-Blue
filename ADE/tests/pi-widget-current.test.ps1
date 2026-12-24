$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$widget=[IO.Path]::GetFullPath((Join-Path $root '..'))
$entry=Join-Path $root 'scripts\Apply-PiWidget.ps1'
$compat=Join-Path $widget 'Deploy-AdeIntegration.ps1'
$exe=Join-Path $widget 'app\AdeBlue.exe'
$before=(Get-FileHash -LiteralPath (Join-Path $widget 'app\AdeBlue.dll')).Hash
$pwsh=(Get-Process -Id $PID).Path
foreach($file in @($entry,$compat)){
 $output=& $pwsh -NoProfile -File $file
 if($LASTEXITCODE -ne 0){throw "Dry run failed: $file"}
 $plan=$output | ConvertFrom-Json
 if($plan.widget -ne $exe -or $plan.filesReplaced -ne $false -or $plan.workersTouched -ne $false -or $plan.apply -ne $false){throw "Unsafe dry-run plan: $file"}
}
& $pwsh -NoProfile -File $entry -ExpectedPid 1 2>$null | Out-Null
if($LASTEXITCODE -eq 0){throw 'Incorrect PID was accepted'}
if((Get-FileHash -LiteralPath (Join-Path $widget 'app\AdeBlue.dll')).Hash -ne $before){throw 'Dry run changed the active executable'}
Write-Output 'Current widget entry and compatibility dry runs passed; incorrect PID rejected; active DLL unchanged.'

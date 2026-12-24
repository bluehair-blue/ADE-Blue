$ErrorActionPreference = 'Stop'
$infoPath = Join-Path $PSScriptRoot '..\work\long-history-ui-check.json'
$info = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json
$target = [IO.Path]::GetFullPath($info.root)
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
if (-not $target.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($target) -notlike 'ade-history-ui-*') { throw 'Unexpected test directory; no changes made.' }
$testProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$($info.pid)"
if ($testProcess) {
    if ($testProcess.CommandLine -notlike '*work/long-history-ui-check.mjs*') { throw 'PID was reused or identity changed; no changes made.' }
    $endpoint = [Uri]$info.url
    if ($endpoint.Host -ne '127.0.0.1' -or $endpoint.Port -ne 2327) { throw 'Unexpected test endpoint; no changes made.' }
    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:2327/api/service/stop' -ContentType 'application/json' -Body '{}' | Out-Null
    $testHandle = Get-Process -Id $info.pid -ErrorAction SilentlyContinue
    if ($testHandle -and -not $testHandle.WaitForExit(10000)) { throw 'Test process still running; files preserved.' }
}
if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
[pscustomobject]@{ TestProcessRunning = [bool](Get-Process -Id $info.pid -ErrorAction SilentlyContinue); TestDirectoryPresent = (Test-Path -LiteralPath $target) }
. (Join-Path $PSScriptRoot '..\..\Settings.ps1')
Invoke-RestMethod ('http://127.0.0.1:'+(Get-AdeBlueSettings).port+'/api/health')

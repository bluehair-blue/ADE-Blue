param(
    [switch]$Force,
    [switch]$DryRun,
    [string]$Model = '',
    [string]$Thinking = '',
    [string]$OutputPath = ''
)
# Claude·Pi(ADE)·AGY CLI·Antigravity App 세션을 읽어 '오늘의 할 일' 파일을 갱신한다.
# Publish-Usage.ps1의 Enter-PriorityLock과 충돌하지 않도록 전용 뮤텍스를 쓴다.
$ErrorActionPreference = 'Stop'
$dataDir = Join-Path $PSScriptRoot 'data'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($dataDir).ToLowerInvariant())
    $key = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '')
} finally {
    $sha.Dispose()
}
$lock = [Threading.Mutex]::new($false, ('Local\AdeBlue-TodoRefresh-' + $key.Substring(0, 24)))
$acquired = $false
try {
    try { $acquired = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (-not $acquired) {
        Write-Output '{"status":"busy","reason":"이전 할 일 갱신이 아직 진행 중입니다."}'
        exit 0
    }
    $scriptArgs = @((Join-Path $PSScriptRoot 'todo-sync\refresh-todo.mjs'))
    if ($Force) { $scriptArgs += '--force' }
    if ($DryRun) { $scriptArgs += '--dry-run' }
    if ($Model) { $scriptArgs += @('--model', $Model) }
    if ($Thinking) { $scriptArgs += @('--thinking', $Thinking) }
    if ($OutputPath) { $scriptArgs += @('--output', $OutputPath) }
    & node @scriptArgs
    exit $LASTEXITCODE
} finally {
    if ($acquired) { try { $lock.ReleaseMutex() } catch {} }
    $lock.Dispose()
}

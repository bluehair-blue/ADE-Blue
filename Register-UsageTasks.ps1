param(
    [ValidateSet('all', 'agy', 'claude')]
    [string]$Provider = 'all',
    [switch]$Unregister,
    [switch]$Status,
    [int]$AgyIntervalMinutes = 15,
    [int]$ClaudeIntervalMinutes = 60
)
# Windows 작업 스케줄러에 AGY·Claude 사용량 갱신 작업을 콘솔 창 없이(app\runner\AdeBlueRun.exe) 등록·확인·해제한다.
$ErrorActionPreference = 'Stop'

$root = [IO.Path]::GetFullPath($PSScriptRoot)
$runnerExe = Join-Path $root 'app\runner\AdeBlueRun.exe'
$ownerTag = 'owner=AdeBlue-usage-v1'
. (Join-Path $root 'Widget-Task.ps1')
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

$specs = @(
    [ordered]@{
        Id              = 'agy'
        TaskName        = 'ADE Blue AGY 사용량'
        TaskArg         = 'agy-usage'
        ScriptFile      = 'Refresh-AgyUsage.ps1'
        IntervalMinutes = $AgyIntervalMinutes
        StartOffsetMin  = 1
        Description     = "ADE Blue 위젯의 AGY 사용량을 백그라운드로 갱신한다.; $ownerTag"
    },
    [ordered]@{
        Id              = 'claude'
        TaskName        = 'ADE Blue Claude 사용량'
        TaskArg         = 'claude-usage'
        ScriptFile      = 'Refresh-ClaudeUsage.ps1'
        IntervalMinutes = $ClaudeIntervalMinutes
        StartOffsetMin  = 4
        Description     = "ADE Blue 위젯의 Claude 사용량을 백그라운드로 갱신한다.; $ownerTag"
    }
)

$selected = if ($Provider -eq 'all') { $specs } else { @($specs | Where-Object { $_.Id -eq $Provider }) }

function Test-OwnedUsageTask($Task, $Spec) {
    if (-not $Task) { return $true }
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1) { return $false }
    $exec = [string]$actions[0].Execute
    $arg = [string]$actions[0].Arguments
    $scriptPath = Join-Path $root $Spec.ScriptFile
    if ($exec -eq $runnerExe -and $arg.Trim() -eq $Spec.TaskArg) { return $true }
    # 안내/할 일 형식.md의 이전 한 줄 등록 명령(pwsh.exe -File "<root>\Refresh-*Usage.ps1")을 승계한다.
    if ($arg -and $arg.IndexOf($scriptPath, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    return $false
}

if ($Status) {
    foreach ($spec in $selected) {
        foreach ($old in @(Get-LegacyJobTask $spec.TaskArg)) { Write-Output "예전 이름의 작업이 남아 있음: $($old.TaskName) (이 스크립트를 인자 없이 실행하면 새 이름으로 바꿉니다)" }
        $task = Get-ScheduledTask -TaskName $spec.TaskName -ErrorAction SilentlyContinue
        if (-not $task) {
            Write-Output "미등록: $($spec.TaskName)"
            continue
        }
        $info = Get-ScheduledTaskInfo -TaskName $spec.TaskName
        $firstAction = @($task.Actions)[0]
        [pscustomobject]@{
            TaskName           = $task.TaskName
            State              = $task.State
            Execute            = if ($firstAction) { $firstAction.Execute } else { '' }
            Arguments          = if ($firstAction) { $firstAction.Arguments } else { '' }
            LastRunTime        = $info.LastRunTime
            LastTaskResult     = $info.LastTaskResult
            NextRunTime        = $info.NextRunTime
            Hidden             = $task.Settings.Hidden
            StartWhenAvailable = $task.Settings.StartWhenAvailable
        } | Format-List
    }
    exit 0
}

if ($Unregister) {
    foreach ($spec in $selected) {
        Remove-LegacyJobTask $spec.TaskArg
        $task = Get-ScheduledTask -TaskName $spec.TaskName -ErrorAction SilentlyContinue
        if (-not $task) {
            Write-Output "미등록(건너뜀): $($spec.TaskName)"
            continue
        }
        if (-not (Test-OwnedUsageTask $task $spec)) {
            throw "같은 이름의 다른 예약 작업이 있어 해제하지 않았습니다: $($spec.TaskName)`n직접 지우려면: Unregister-ScheduledTask -TaskName '$($spec.TaskName)' -Confirm:`$false"
        }
        Unregister-ScheduledTask -TaskName $spec.TaskName -Confirm:$false -ErrorAction Stop
        Write-Output "해제 완료: $($spec.TaskName)"
    }
    exit 0
}

if ($AgyIntervalMinutes -lt 5 -or $AgyIntervalMinutes -gt 1440) {
    throw "AgyIntervalMinutes는 5~1440 사이여야 합니다(입력: $AgyIntervalMinutes)."
}
if ($ClaudeIntervalMinutes -lt 15 -or $ClaudeIntervalMinutes -gt 1440) {
    throw "ClaudeIntervalMinutes는 15~1440 사이여야 합니다(입력: $ClaudeIntervalMinutes)."
}

$pwshCmd = Get-Command pwsh.exe -ErrorAction SilentlyContinue
if (-not $pwshCmd) {
    throw 'PowerShell 7.5 이상(pwsh.exe)이 필요합니다. 설치: winget install Microsoft.PowerShell'
}
$pwshVerText = "$(& $pwshCmd.Source -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()' 2>$null | Select-Object -Last 1)".Trim()
$pwshVer = $null
if (-not [version]::TryParse(($pwshVerText -replace '-.*$', ''), [ref]$pwshVer) -or $pwshVer -lt [version]'7.5') {
    throw "PowerShell 7.5 이상(pwsh)이 필요합니다(지금: $pwshVerText)."
}

if (-not (Test-Path -LiteralPath $runnerExe -PathType Leaf)) {
    throw "창 없는 예약 실행기가 없습니다: $runnerExe`n먼저 빌드하세요: dotnet publish src\runner\AdeBlueRun.csproj -c Release -o app\runner --nologo"
}

$principal = New-ScheduledTaskPrincipal -UserId $userSid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 3) `
    -Hidden

foreach ($spec in $selected) {
    $scriptPath = Join-Path $root $spec.ScriptFile
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        throw "갱신 스크립트를 찾을 수 없습니다: $scriptPath"
    }
    $existing = Get-ScheduledTask -TaskName $spec.TaskName -ErrorAction SilentlyContinue
    if ($existing -and -not (Test-OwnedUsageTask $existing $spec)) {
        throw "같은 이름의 다른 예약 작업이 있어 덮어쓰지 않았습니다: $($spec.TaskName)`n직접 지우려면: Unregister-ScheduledTask -TaskName '$($spec.TaskName)' -Confirm:`$false"
    }

    $action = New-ScheduledTaskAction `
        -Execute $runnerExe `
        -Argument $spec.TaskArg `
        -WorkingDirectory $root

    $trigger = New-ScheduledTaskTrigger `
        -Once `
        -At (Get-Date).AddMinutes($spec.StartOffsetMin) `
        -RepetitionInterval (New-TimeSpan -Minutes $spec.IntervalMinutes)

    # 새 작업을 등록한 뒤에 예전 작업을 해제한다. 등록이 실패하면 예전 작업이 그대로 돈다. 둘이 겹쳐 돌지 않게 도는 중이면 먼저 멈춘다.
    Stop-LegacyJobTask $spec.TaskArg
    Register-ScheduledTask `
        -TaskName $spec.TaskName `
        -Description $spec.Description `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Force -ErrorAction Stop | Out-Null
    Remove-LegacyJobTask $spec.TaskArg

    Write-Output "등록 완료: $($spec.TaskName) ($($spec.IntervalMinutes)분 주기, 실행: $runnerExe $($spec.TaskArg))"
}

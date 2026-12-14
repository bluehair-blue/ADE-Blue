param(
    [switch]$Unregister,
    [switch]$Status,
    [int]$IntervalMinutes = 30,
    [string]$TaskName = 'ADE Next 오늘의 할 일'
)
# Windows 작업 스케줄러에 30분 주기 + 로그온 시 '오늘의 할 일' 헤드리스 갱신 작업을 등록·해제한다.
$ErrorActionPreference = 'Stop'

if ($Status) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { Write-Output "미등록: $TaskName"; exit 0 }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    [pscustomobject]@{
        TaskName       = $task.TaskName
        State          = $task.State
        LastRunTime    = $info.LastRunTime
        LastTaskResult = $info.LastTaskResult
        NextRunTime    = $info.NextRunTime
        Hidden         = $task.Settings.Hidden
        StartWhenAvailable = $task.Settings.StartWhenAvailable
    } | Format-List
    exit 0
}

if ($Unregister) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    Write-Output "해제 완료: $TaskName"
    exit 0
}

if ($IntervalMinutes -lt 5 -or $IntervalMinutes -gt 1440) {
    throw "IntervalMinutes는 5~1440 사이여야 합니다(입력: $IntervalMinutes)."
}

$pwshCmd = Get-Command pwsh.exe -ErrorAction SilentlyContinue
$pwsh = if ($pwshCmd) { $pwshCmd.Source } else { (Get-Command powershell.exe -ErrorAction Stop).Source }
$scriptPath = Join-Path $PSScriptRoot 'Refresh-Todo.ps1'
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw "Refresh-Todo.ps1을 찾을 수 없습니다: $scriptPath"
}

$action = New-ScheduledTaskAction `
    -Execute $pwsh `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -File `"$scriptPath`"" `
    -WorkingDirectory $PSScriptRoot

# 1) 등록 1분 뒤 첫 실행 + 30분 무기한 반복(재부팅 후에도 스케줄 유지)
# 2) 로그온 직후 즉시 보충 실행(재부팅 후 다음 30분 주기를 기다리지 않음)
$repeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -Hidden

try {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Description 'ADE Next 위젯의 오늘의 할 일을 30분마다 헤드리스(AGY → Copilot)로 갱신한다.' `
        -Action $action `
        -Trigger @($repeatTrigger, $logonTrigger) `
        -Settings $settings `
        -Force | Out-Null
    Write-Output "등록 완료: $TaskName ($IntervalMinutes분 주기 + 로그온 시, 실행: $pwsh)"
} catch {
    # 비관리자 세션에서 로그온 트리거 등록이 거부되면 30분 반복 트리거(StartWhenAvailable)만으로 등록한다.
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Description 'ADE Next 위젯의 오늘의 할 일을 30분마다 헤드리스(AGY → Copilot)로 갱신한다.' `
        -Action $action `
        -Trigger $repeatTrigger `
        -Settings $settings `
        -Force | Out-Null
    Write-Output "등록 완료(반복 트리거만, 로그온 트리거는 권한 부족으로 생략): $TaskName ($IntervalMinutes분 주기, 실행: $pwsh)"
}

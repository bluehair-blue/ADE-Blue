param(
    [switch]$Unregister,
    [switch]$Status,
    [int]$IntervalMinutes = 30,
    [string]$TaskName = 'ADE Blue 오늘의 할 일'
)
# Windows 작업 스케줄러에 30분 주기 + 로그온 시 '오늘의 할 일' 헤드리스 갱신 작업을 콘솔 창 없이(app\runner\AdeBlueRun.exe) 등록·해제한다.
$ErrorActionPreference = 'Stop'

$root = [IO.Path]::GetFullPath($PSScriptRoot)
$runnerExe = Join-Path $root 'app\runner\AdeBlueRun.exe'
$scriptPath = Join-Path $root 'Refresh-Todo.ps1'
$ownerTag = 'owner=AdeBlue-todo-v1'
. (Join-Path $root 'Widget-Task.ps1')
# 다른 이름으로 따로 등록할 때는 예전 작업을 건드리지 않는다.
$replacesLegacy = $TaskName -eq 'ADE Blue 오늘의 할 일'

function Test-OwnedTodoTask($Task) {
    if (-not $Task) { return $true }
    $actions = @($Task.Actions)
    if ($actions.Count -ne 1) { return $false }
    $exec = [string]$actions[0].Execute
    $arg = [string]$actions[0].Arguments
    if ($exec -eq $runnerExe -and $arg.Trim() -eq 'todo') { return $true }
    if ($arg -and $arg.IndexOf($scriptPath, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    return $false
}

if ($Status) {
    if ($replacesLegacy) { foreach ($old in @(Get-LegacyJobTask 'todo')) { Write-Output "예전 이름의 작업이 남아 있음: $($old.TaskName) (이 스크립트를 인자 없이 실행하면 새 이름으로 바꿉니다)" } }
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { Write-Output "미등록: $TaskName"; exit 0 }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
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
    exit 0
}

if ($Unregister) {
    if ($replacesLegacy) { Remove-LegacyJobTask 'todo' }
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { Write-Output "미등록(건너뜀): $TaskName"; exit 0 }
    if (-not (Test-OwnedTodoTask $task)) {
        throw "같은 이름의 다른 예약 작업이 있어 해제하지 않았습니다: $TaskName`n직접 지우려면: Unregister-ScheduledTask -TaskName '$TaskName' -Confirm:`$false"
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    Write-Output "해제 완료: $TaskName"
    exit 0
}

if ($IntervalMinutes -lt 5 -or $IntervalMinutes -gt 1440) {
    throw "IntervalMinutes는 5~1440 사이여야 합니다(입력: $IntervalMinutes)."
}

if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
    throw "Refresh-Todo.ps1을 찾을 수 없습니다: $scriptPath"
}
if (-not (Test-Path -LiteralPath $runnerExe -PathType Leaf)) {
    throw "창 없는 예약 실행기가 없습니다: $runnerExe`n먼저 빌드하세요: dotnet publish src\runner\AdeBlueRun.csproj -c Release -o app\runner --nologo"
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and -not (Test-OwnedTodoTask $existing)) {
    throw "같은 이름의 다른 예약 작업이 있어 덮어쓰지 않았습니다: $TaskName`n직접 지우려면: Unregister-ScheduledTask -TaskName '$TaskName' -Confirm:`$false"
}

$action = New-ScheduledTaskAction `
    -Execute $runnerExe `
    -Argument 'todo' `
    -WorkingDirectory $root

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

$description = "ADE Blue 위젯의 오늘의 할 일을 30분마다 헤드리스(AGY → Copilot)로 갱신한다.; $ownerTag"

# 새 작업을 등록한 뒤에 예전 작업을 해제한다. 등록이 실패하면 예전 작업이 그대로 돈다. 둘이 겹쳐 돌지 않게 도는 중이면 먼저 멈춘다.
if ($replacesLegacy) { Stop-LegacyJobTask 'todo' }
try {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Description $description `
        -Action $action `
        -Trigger @($repeatTrigger, $logonTrigger) `
        -Settings $settings `
        -Force -ErrorAction Stop | Out-Null
    Write-Output "등록 완료: $TaskName ($IntervalMinutes분 주기 + 로그온 시, 실행: $runnerExe todo)"
} catch {
    # 비관리자 세션에서 로그온 트리거 등록이 거부되면 30분 반복 트리거(StartWhenAvailable)만으로 등록한다.
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Description $description `
        -Action $action `
        -Trigger $repeatTrigger `
        -Settings $settings `
        -Force -ErrorAction Stop | Out-Null
    Write-Output "등록 완료(반복 트리거만, 로그온 트리거는 권한 부족으로 생략): $TaskName ($IntervalMinutes분 주기, 실행: $runnerExe todo)"
}
if ($replacesLegacy) { Remove-LegacyJobTask 'todo' }

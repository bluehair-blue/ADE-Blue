$ErrorActionPreference = 'Stop'
$widgetTaskName = 'ADE Blue Widget'
$widgetTaskPath = '\'
$widgetExePath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'app\AdeBlue.exe'))
$widgetUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$widgetTaskDescription = 'AdeBlue independent desktop widget; owner=AdeBlue-v1'

function Get-OwnedWidgetTask {
    $task = Get-ScheduledTask -TaskPath $widgetTaskPath -ErrorAction Stop |
        Where-Object TaskName -EQ $widgetTaskName
    if (!$task) { return $null }
    $taskUserSid = if ($task.Principal.UserId -match '^S-1-') {
        ([Security.Principal.SecurityIdentifier]$task.Principal.UserId).Value
    } else {
        ([Security.Principal.NTAccount]$task.Principal.UserId).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    $actions = @($task.Actions)
    if ($actions.Count -ne 1 -or $actions[0].Execute -ne $widgetExePath -or
        $actions[0].Arguments -or $actions[0].WorkingDirectory -ne $PSScriptRoot -or $taskUserSid -ne $widgetUserSid -or
        $task.Description -ne $widgetTaskDescription) {
        $current = if ($actions.Count) { $actions[0].Execute } else { '(없음)' }
        throw "같은 이름의 다른 예약 작업이 있습니다. 기존 작업은 변경하지 않았습니다.`n기존 작업의 실행 경로: $current`n이 폴더의 위젯으로 바꾸려면 먼저 해제하세요: Unregister-ScheduledTask -TaskName '$widgetTaskName' -Confirm:`$false"
    }
    return $task
}

# v0.1.0까지는 이름이 Codex Next, v0.2.x까지는 ADE Next였다. 그 이름의 예약 작업과 실행 파일을 두면 로그인할 때 위젯이 둘 뜬다(뮤텍스 이름도 달라 서로 막지 못한다).
$legacyWidgets = @(
    @{ TaskName = 'ADE Next Widget'; Description = 'AdeNext independent desktop widget; owner=AdeNext-v1'; Process = 'AdeNext' },
    @{ TaskName = 'Codex Next Widget'; Description = 'CodexNext independent desktop widget; owner=CodexNext-v1'; Process = 'CodexNext' }
)

function Test-CurrentUserTask($Task) {
    # 지워진 계정의 작업은 이름을 SID로 바꾸지 못한다. 내 것이 아니다.
    try {
        $sid = if ($Task.Principal.UserId -match '^S-1-') { $Task.Principal.UserId }
            else { ([Security.Principal.NTAccount]$Task.Principal.UserId).Translate([Security.Principal.SecurityIdentifier]).Value }
    } catch { return $false }
    return $sid -eq $widgetUserSid
}

function Get-LegacyWidgetExe($Legacy) { [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "app\$($Legacy.Process).exe")) }

# 이 계정이 등록한 옛 이름의 작업 가운데 이 폴더의 것이거나 실행 파일이 사라진 것. 다른 폴더에서 쓰고 있는 설치의 작업은 건드리지 않는다.
function Get-LegacyWidgetTask {
    foreach ($task in @(Get-ScheduledTask -TaskPath $widgetTaskPath -ErrorAction Stop)) {
        $legacy = $legacyWidgets | Where-Object { $_.TaskName -eq $task.TaskName -and $_.Description -eq $task.Description }
        $actions = @($task.Actions)
        if (!$legacy -or $actions.Count -ne 1 -or !(Test-CurrentUserTask $task)) { continue }
        if ($actions[0].Execute -eq (Get-LegacyWidgetExe $legacy) -or !(Test-Path -LiteralPath $actions[0].Execute)) { $task }
    }
}

# 옛 위젯이 app의 DLL을 잡고 있으면 새 실행 파일을 쓸 수 없다. 폴더 이름을 바꾼 PC에서는 옛 경로에서 뜬 프로세스가 남아 있을 수 있다.
function Stop-LegacyWidget {
    $paths = @($legacyWidgets | ForEach-Object { Get-LegacyWidgetExe $_ })
    foreach ($task in @(Get-LegacyWidgetTask)) {
        $paths += $task.Actions[0].Execute
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $widgetTaskPath }
    }
    foreach ($process in @(Get-Process -Name $legacyWidgets.Process -ErrorAction SilentlyContinue | Where-Object { $paths -contains $_.Path })) {
        Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
        if (!$process.WaitForExit(10000)) { throw "예전 위젯(PID $($process.Id))이 끝나지 않았습니다. 직접 끈 뒤 다시 실행하세요." }
    }
}

function Remove-LegacyWidget {
    Stop-LegacyWidget
    foreach ($task in @(Get-LegacyWidgetTask)) {
        Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $widgetTaskPath -Confirm:$false
    }
    foreach ($legacy in $legacyWidgets) {
        Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'app') -Filter "$($legacy.Process).*" -File -ErrorAction SilentlyContinue |
            Remove-Item
    }
}

# 할 일·사용량 예약 작업도 v0.2.x까지는 ADE Next 이름이었다. Id는 실행기에 주는 인자이자 새 작업과 잇는 이름이다.
$legacyJobRunner = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'app\runner\AdeNextRun.exe'))
$legacyJobs = @(
    @{ Id = 'todo'; TaskName = 'ADE Next 오늘의 할 일'; Owner = 'owner=AdeNext-todo-v1'; Script = 'Refresh-Todo.ps1' },
    @{ Id = 'agy-usage'; TaskName = 'ADE Next AGY 사용량'; Owner = 'owner=AdeNext-usage-v1'; Script = 'Refresh-AgyUsage.ps1' },
    @{ Id = 'claude-usage'; TaskName = 'ADE Next Claude 사용량'; Owner = 'owner=AdeNext-usage-v1'; Script = 'Refresh-ClaudeUsage.ps1' }
)

function Get-LegacyJobTask([string]$Id) {
    $legacy = $legacyJobs | Where-Object { $_.Id -eq $Id }
    foreach ($task in @(Get-ScheduledTask -TaskPath $widgetTaskPath -ErrorAction Stop | Where-Object { $_.TaskName -eq $legacy.TaskName })) {
        $actions = @($task.Actions)
        if ($actions.Count -ne 1 -or !(Test-CurrentUserTask $task)) { continue }
        $arguments = "$($actions[0].Arguments)".Trim()
        $byRunner = "$($task.Description)" -like "*; $($legacy.Owner)" -and $arguments -eq $Id -and
            ($actions[0].Execute -eq $legacyJobRunner -or !(Test-Path -LiteralPath $actions[0].Execute))
        # v0.2.0의 안내는 이 폴더의 갱신 스크립트를 pwsh로 바로 부르게 했고 소유 표시가 없었다.
        $byScript = $arguments.IndexOf((Join-Path $PSScriptRoot $legacy.Script), [StringComparison]::OrdinalIgnoreCase) -ge 0
        if ($byRunner -or $byScript) { $task }
    }
}

function Stop-LegacyJobTask([string]$Id) {
    foreach ($task in @(Get-LegacyJobTask $Id)) {
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $widgetTaskPath }
    }
}

function Remove-LegacyJobTask([string]$Id) {
    Stop-LegacyJobTask $Id
    foreach ($task in @(Get-LegacyJobTask $Id)) {
        Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $widgetTaskPath -Confirm:$false -ErrorAction Stop
        Write-Output "예전 이름의 작업 해제 완료: $($task.TaskName)"
    }
}

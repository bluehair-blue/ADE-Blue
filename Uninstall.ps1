# 위젯을 끄고 로그인 자동 시작 및 이 폴더에 등록된 사용량·할 일 예약 작업을 지운다. settings/, data/, ADE와 그 런타임 폴더는 남긴다.
# 저장소 루트에서 실행한다: powershell -NoProfile -ExecutionPolicy Bypass -File Uninstall.ps1
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'Stop-Widget.ps1')
. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
$task = Get-OwnedWidgetTask
if ($task) {
    Unregister-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath -Confirm:$false
    Write-Host "예약 작업 '$widgetTaskName'을 지웠습니다."
} else { Write-Host '이 폴더의 예약 작업이 없습니다.' }
# 예전 이름(ADE Next, Codex Next)으로 등록한 것도 걷어낸다.
foreach ($old in @(Get-LegacyWidgetTask)) {
    Unregister-ScheduledTask -TaskName $old.TaskName -TaskPath $widgetTaskPath -Confirm:$false
    Write-Host "예전 이름의 예약 작업 '$($old.TaskName)'을 지웠습니다."
}
foreach ($job in $legacyJobs) { Remove-LegacyJobTask $job.Id | Out-Host }

$root = [IO.Path]::GetFullPath($PSScriptRoot)
$runnerExe = Join-Path $root 'app\runner\AdeBlueRun.exe'
$optionalTasks = @(
    @{ Name = 'ADE Blue 오늘의 할 일'; Arg = 'todo'; Script = (Join-Path $root 'Refresh-Todo.ps1') },
    @{ Name = 'ADE Blue AGY 사용량'; Arg = 'agy-usage'; Script = (Join-Path $root 'Refresh-AgyUsage.ps1') },
    @{ Name = 'ADE Blue Claude 사용량'; Arg = 'claude-usage'; Script = (Join-Path $root 'Refresh-ClaudeUsage.ps1') }
)
foreach ($entry in $optionalTasks) {
    $opt = Get-ScheduledTask -TaskName $entry.Name -ErrorAction SilentlyContinue
    if (-not $opt) { continue }
    $actions = @($opt.Actions)
    if ($actions.Count -ne 1) { continue }
    $exec = [string]$actions[0].Execute
    $arg = [string]$actions[0].Arguments
    $owned = ($exec -eq $runnerExe -and $arg.Trim() -eq $entry.Arg) -or
        ($arg -and $arg.IndexOf($entry.Script, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    if ($owned) {
        Unregister-ScheduledTask -TaskName $entry.Name -Confirm:$false
        Write-Host "예약 작업 '$($entry.Name)'을 지웠습니다."
    }
}

Write-Host '위젯을 껐습니다. 설정(settings), 데이터(data), ADE는 그대로 있습니다. ADE 서버와 Pi 콘솔은 위젯과 따로 돌아 켜져 있을 수 있습니다.'

. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
if (!(Test-Path -LiteralPath $widgetExePath -PathType Leaf)) { throw '위젯 실행 파일이 없습니다.' }
$existingTask = Get-OwnedWidgetTask
$action = New-ScheduledTaskAction -Execute $widgetExePath -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $widgetUserSid
$principal = New-ScheduledTaskPrincipal -UserId $widgetUserSid -LogonType Interactive -RunLevel Limited
# 위젯·WebView2 관제 창과 그 자식 프로세스는 기본 작업 스케줄러 우선순위(7: BelowNormal/Low IO/Low Page)로 뜨면
# 백그라운드 동안 GPU·렌더러 워킹셋이 과도하게 밀려나 첫 스크롤이 버벅이므로 일반 앱과 같은 Priority 4를 쓴다.
$settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$task = Register-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description $widgetTaskDescription -Force
$verified = Get-OwnedWidgetTask
if (!$verified -or !$verified.Settings.Enabled -or $verified.Settings.ExecutionTimeLimit -ne 'PT0S' -or $verified.Settings.Priority -ne 4) {
    throw '자동 시작 등록 확인에 실패했습니다.'
}
# 새 작업이 확인된 뒤에 예전 이름의 것을 걷어낸다. 등록이 실패하면 예전 것이 그대로 남는다.
Remove-LegacyWidget
[ordered]@{ taskName=$widgetTaskName; taskPath=$widgetTaskPath; userSid=$widgetUserSid;
    executable=$widgetExePath; registeredAt=(Get-Date).ToString('o');
    launchMode='Windows Task Scheduler / InteractiveToken / Limited';
    logonAutoStart=$true; executionTimeLimit='PT0S'; priority=4 } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'data\widget-startup.json') -Encoding UTF8
'로그인 자동 시작을 독립 예약 작업으로 설정했습니다.'
